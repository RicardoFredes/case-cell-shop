import { describe, expect, it } from 'vitest';
import { translateInvoiceResponse } from './erp-invoice.translator.js';
import { ERP_REJECTED_REASON, ErpInvalidResponseError, ErpInvoiceRejectedError } from './errors.js';

describe('translateInvoiceResponse', () => {
  it('turns a rejection into ErpInvoiceRejectedError with our reason and the ERP message', () => {
    // Act
    const translate = () => translateInvoiceResponse({ status: 'rejected', message: 'pedido sem itens' });

    // Assert
    expect(translate).toThrow(ErpInvoiceRejectedError);
    expect(translate).toThrow(
      expect.objectContaining({ reason: ERP_REJECTED_REASON, erpMessage: 'pedido sem itens' }),
    );
  });

  it.each([
    ['issued without invoiceId', { status: 'issued' }],
    ['invoiceId of the wrong type', { status: 'issued', invoiceId: 42 }],
    ['unknown status', { status: 'queued', invoiceId: 'nf-1' }],
    ['no body', undefined],
  ])('treats %s as a technical error, not a rejection', (_, raw) => {
    // Act
    const translate = () => translateInvoiceResponse(raw);

    // Assert
    expect(translate).toThrow(ErpInvalidResponseError);
  });

  it('returns the invoice id of an issued invoice', () => {
    // Act
    const invoice = translateInvoiceResponse({ status: 'issued', invoiceId: 'nf-1', extra: 'ignorado' });

    // Assert
    expect(invoice).toEqual({ invoiceId: 'nf-1' });
  });
});
