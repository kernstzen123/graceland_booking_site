import { describe, expect, it } from 'vitest';
import { paymentLabel } from '@/lib/payment-labels';

describe('payment shown on the booking details page', () => {
  it('a staff booking saved as not paid yet does not show Manual EFT', () => {
    expect(paymentLabel({ status: 'UNPAID', payment_method: 'MANUAL_EFT' })).toBe('Not paid yet (staff booking)');
    expect(paymentLabel({ status: 'CANCELLED', payment_method: 'MANUAL_EFT', voucher_issued: false })).toBe('Not paid (staff booking)');
  });
  it('an unpaid online booking says how the customer chose to pay', () => {
    expect(paymentLabel({ status: 'UNPAID', payment_method: null, payment_choice: 'PAYFAST' })).toBe('Not paid yet (chose PayFast, payment not completed)');
    expect(paymentLabel({ status: 'UNPAID', payment_method: null, payment_choice: 'EFT' })).toBe('Not paid yet (chose manual EFT)');
    expect(paymentLabel({ status: 'PAYMENT_FAILED', payment_method: null, payment_choice: 'PAYFAST' })).toBe('Not paid yet (PayFast card payment failed)');
    // Switched to EFT after a declined card: the latest choice wins.
    expect(paymentLabel({ status: 'PAYMENT_FAILED', payment_method: null, payment_choice: 'EFT' })).toBe('Not paid yet (chose manual EFT)');
    // Deleted automatically after 24 hours unpaid.
    expect(paymentLabel({ status: 'CANCELLED', payment_method: null, payment_choice: 'PAYFAST', voucher_issued: false })).toBe('Not paid (chose PayFast, payment not completed)');
    // Made before the choice was recorded.
    expect(paymentLabel({ status: 'UNPAID', payment_method: null })).toBe('Not paid yet');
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
