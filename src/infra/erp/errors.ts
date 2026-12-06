/** Stored as the order's `status_reason`: ours, short and stable, whatever message the ERP sends. */
export const ERP_REJECTED_REASON = 'erp_rejected';

/**
 * The ERP validated the order and rejected it: a final answer, nothing was issued, and repeating the call
 * gives the same result.
 */
export class ErpInvoiceRejectedError extends Error {
  readonly reason = ERP_REJECTED_REASON;
  /** The ERP's own text, for logs only: its format is not ours and may change. */
  readonly erpMessage: string;

  constructor(erpMessage: string) {
    super(`ERP rejeitou o faturamento: ${erpMessage}`);
    this.name = 'ErpInvoiceRejectedError';
    this.erpMessage = erpMessage;
  }
}

/**
 * The ERP answered in a shape we do not recognize. A technical error, not a rejection: we cannot tell
 * whether the invoice was issued.
 */
export class ErpInvalidResponseError extends Error {
  constructor(operation: string, cause: unknown) {
    super(`resposta do ERP fora do formato esperado em ${operation}`, { cause });
    this.name = 'ErpInvalidResponseError';
  }
}

/**
 * The ERP answered with a failure (like an HTTP 5xx). Unlike a timeout, the ERP said it failed; for a
 * write, callers still treat it as an uncertain outcome, because a failing ERP may have applied part of it.
 */
export class ErpUnavailableError extends Error {
  readonly operation: string;

  constructor(operation: string) {
    super(`ERP indisponível em ${operation}`);
    this.name = 'ErpUnavailableError';
    this.operation = operation;
  }
}
