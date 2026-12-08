import { describe, expect, it } from 'vitest';
import { FakePaymentGateway } from './fake-payment-gateway.js';
import type { PaymentAuthorizationRequest } from './payment-gateway.js';

type SutTypes = { sut: FakePaymentGateway };

const makeSut = (): SutTypes => ({ sut: new FakePaymentGateway() });

const makeAuthorizationRequest = (
  overrides: Partial<PaymentAuthorizationRequest> = {},
): PaymentAuthorizationRequest => ({
  orderId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  totalCents: 11980,
  currency: 'BRL',
  ...overrides,
});

describe('FakePaymentGateway', () => {
  it('rejects when the signal is already aborted', async () => {
    // Arrange
    const { sut } = makeSut();
    const signal = AbortSignal.abort(new Error('cancelado'));

    // Act
    const promise = sut.authorize(makeAuthorizationRequest(), { signal });

    // Assert
    await expect(promise).rejects.toThrow('cancelado');
    expect(sut.payments()).toEqual([]);
  });

  it('rejects the capture of a payment it never authorized', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    const promise = sut.capture('pay_unknown');

    // Assert
    await expect(promise).rejects.toThrow('pay_unknown');
  });

  it('returns the same payment when the same order is authorized again', async () => {
    // Arrange
    const { sut } = makeSut();
    const first = await sut.authorize(makeAuthorizationRequest());

    // Act
    const second = await sut.authorize(makeAuthorizationRequest());

    // Assert
    expect(second).toEqual(first);
    expect(sut.payments()).toHaveLength(1);
  });

  it('keeps a captured payment captured when capture or cancel is repeated', async () => {
    // Arrange
    const { sut } = makeSut();
    const { paymentId } = await sut.authorize(makeAuthorizationRequest());
    await sut.capture(paymentId);

    // Act
    await sut.capture(paymentId);
    await sut.cancel(paymentId);

    // Assert
    expect(sut.payments()).toEqual([expect.objectContaining({ paymentId, status: 'captured' })]);
  });

  it('cancels an authorized payment once', async () => {
    // Arrange
    const { sut } = makeSut();
    const { paymentId } = await sut.authorize(makeAuthorizationRequest());

    // Act
    await sut.cancel(paymentId);
    await sut.cancel(paymentId);

    // Assert
    expect(sut.payments()).toEqual([expect.objectContaining({ paymentId, status: 'cancelled' })]);
  });

  it('authorizes an order and holds the payment', async () => {
    // Arrange
    const { sut } = makeSut();
    const request = makeAuthorizationRequest();

    // Act
    const { paymentId } = await sut.authorize(request);

    // Assert
    expect(paymentId).toMatch(/^pay_/);
    expect(sut.payments()).toEqual([{ paymentId, status: 'authorized', request }]);
  });
});
