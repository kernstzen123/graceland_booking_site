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

type LabelBooking = { status: string; payment_method?: string | null; payment_choice?: string | null; voucher_issued?: boolean | null };

/** How an unpaid booking was meant to be paid: who made it, or what the customer chose online. */
export function unpaidHow(booking: LabelBooking) {
  // A staff booking saved as "Not paid yet" is stored as MANUAL_EFT (that marks it as a staff booking), but nothing was paid.
  if (booking.payment_method === 'MANUAL_EFT') return 'staff booking';
  if (booking.payment_choice === 'EFT') return 'chose manual EFT';
  if (booking.status === 'PAYMENT_FAILED') return 'PayFast card payment failed';
  if (booking.payment_choice === 'PAYFAST') return 'chose PayFast, payment not completed';
  return null;
}

/** Unpaid bookings say so, and how they were meant to be paid, rather than showing a payment method. */
export function paymentLabel(booking: LabelBooking) {
  if (booking.status === 'PAYMENT_PENDING') return 'Not paid yet: proof of payment waiting for review';
  if (['UNPAID', 'PAYMENT_FAILED'].includes(booking.status)) {
    const how = unpaidHow(booking);
    return how ? `Not paid yet (${how})` : 'Not paid yet';
  }
  // A cancelled booking that was never paid (refunded bookings always have a voucher issued).
  if (booking.status === 'CANCELLED' && !booking.voucher_issued && (!booking.payment_method || booking.payment_method === 'MANUAL_EFT')) {
    const how = unpaidHow(booking);
    return how ? `Not paid (${how})` : 'Not paid';
  }
  const method = booking.payment_method || '';
  return LABELS[method] || method || 'Not recorded';
}
