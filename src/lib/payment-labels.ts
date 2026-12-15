/** How a booking's payment is shown to staff on the booking details page. Safe to use in the browser. */
import { GATE_PAYMENT_LABELS } from '@/lib/walk-ins';

const LABELS: Record<string, string> = {
  PAYFAST: 'PayFast',
  MANUAL_EFT: 'Manual EFT',
  VOUCHER: 'Voucher',
  ADMIN_OVERRIDE: 'Marked paid by staff',
  IMPORTED: 'Booking book (imported)',
  OFFICE_CASH: 'Office / phone: Cash',
  OFFICE_CARD: 'Office / phone: Card machine',
  OFFICE_EFT: 'Office / phone: EFT received',
  CASH: 'Cash',
  CARD: 'Card',
  EFT: 'EFT',
  ...GATE_PAYMENT_LABELS,
};

/**
 * Unpaid bookings say so rather than showing a payment method: a staff booking saved as
 * "Not paid yet" is stored as MANUAL_EFT (that marks it as a staff booking), but nothing was paid.
 */
export function paymentLabel(booking: { status: string; payment_method?: string | null; voucher_issued?: boolean | null }) {
  if (booking.status === 'PAYMENT_PENDING') return 'Not paid yet: proof of payment waiting for review';
  if (['UNPAID', 'PAYMENT_FAILED'].includes(booking.status)) return 'Not paid yet';
  // A cancelled booking that was never paid (refunded bookings always have a voucher issued).
  if (booking.status === 'CANCELLED' && !booking.voucher_issued && (!booking.payment_method || booking.payment_method === 'MANUAL_EFT')) return 'Not paid';
  const method = booking.payment_method || '';
  return LABELS[method] || method || 'Not recorded';
}
