import { describe, expect, it } from 'vitest';
import { paymentLabel } from '@/lib/payment-labels';

describe('payment shown on the booking details page', () => {
  it('a staff booking saved as not paid yet does not show Manual EFT', () => {
    expect(paymentLabel({ status: 'UNPAID', payment_method: 'MANUAL_EFT' })).toBe('Not paid yet');
    expect(paymentLabel({ status: 'CANCELLED', payment_method: 'MANUAL_EFT', voucher_issued: false })).toBe('Not paid');
  });
  it('a proof under review says so', () => {
    expect(paymentLabel({ status: 'PAYMENT_PENDING', payment_method: null })).toMatch(/proof of payment waiting/);
  });
  it('paid bookings show how they were paid', () => {
    expect(paymentLabel({ status: 'PAID', payment_method: 'MANUAL_EFT' })).toBe('Manual EFT');
    expect(paymentLabel({ status: 'PAID', payment_method: 'PAYFAST' })).toBe('PayFast');
    expect(paymentLabel({ status: 'PAID', payment_method: 'GATE_CARD' })).toBe('Walk-in: Card machine');
    expect(paymentLabel({ status: 'CANCELLED', payment_method: 'PAYFAST', voucher_issued: true })).toBe('PayFast');
  });
});
