import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import { checkRateLimit, getClientAddress } from '@/lib/request-security';

export async function GET(request: Request) {
  const reference = new URL(request.url).searchParams.get('reference')?.trim();
  if (!reference) return NextResponse.json({ success: false, error: 'Reference is required' }, { status: 400 });

  // Rate-limit by IP and by reference to prevent enumeration (only the status is returned, no personal
  // details). The PayFast return page checks every 3 seconds (20 a minute) while it waits for the
  // payment confirmation, so the limits leave room for that; lower ones made it miss the confirmation.
  const ip = getClientAddress(request);
  if (!(await checkRateLimit(request, 'status-ip', 60, 60, ip))) {
    return NextResponse.json({ success: false, error: 'Too many requests. Please wait a moment and try again.' }, { status: 429 });
  }
  if (!(await checkRateLimit(request, 'status-ref', 30, 60, reference))) {
    return NextResponse.json({ success: false, error: 'Too many requests. Please wait a moment and try again.' }, { status: 429 });
  }

  const { data: booking, error } = await supabase
    .from('bookings')
    .select('status, notes, expires_at, total_amount, amount_due, visit_date, tickets_emailed_at, payment_failed_at, attention_reason, payments(status)')
    .eq('reference', reference)
    .maybeSingle();

  // Return the same generic message for DB errors and missing bookings
  if (error || !booking) return NextResponse.json({ success: false, error: 'Booking not found' }, { status: 404 });

  const paid = ['PAID', 'CONFIRMED'].includes(booking.status);
  const expired = ['UNPAID', 'PAYMENT_PENDING'].includes(booking.status) && booking.expires_at && new Date(booking.expires_at).getTime() <= Date.now();
  // A failed PayFast attempt can be followed by a successful retry, so a paid
  // booking is never reported as failed. (The notes markers are from bookings
  // made before these columns existed.)
  const failed = !paid && (booking.status === 'PAYMENT_FAILED' || Boolean(booking.payment_failed_at) || Boolean(booking.notes?.includes('PAYFAST_FAILED')));
  // The payment reached us but the booking could not be confirmed automatically
  // (e.g. it was paid after its hold ran out and the date or hut filled up, or
  // the amount did not match). Staff have been alerted; the customer is told
  // their payment was received and that the team will contact them.
  const needsReview = !paid && Boolean(booking.attention_reason) && (booking.payments || []).some(payment => payment.status === 'COMPLETE');
  const ticketsEmailed = Boolean(booking.tickets_emailed_at) || Boolean(booking.notes?.includes('TICKETS_EMAIL_SENT'));

  // Return only what the customer needs to see their own status — NO PII.
  return NextResponse.json({
    success: true,
    status: booking.status,
    paymentState: paid ? 'PAID' : needsReview ? 'NEEDS_REVIEW' : failed ? 'FAILED' : expired ? 'EXPIRED' : 'PENDING',
    ready: paid && ticketsEmailed,
    amountDue: Number(booking.amount_due ?? booking.total_amount ?? 0),
    visitDate: booking.visit_date ?? null,
    // customer object intentionally omitted — PII must not be exposed via
    // an unauthenticated, guessable endpoint. The client persists customer
    // details in sessionStorage before the PayFast redirect.
  });
}
