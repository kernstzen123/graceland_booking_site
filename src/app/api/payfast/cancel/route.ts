import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import { checkRateLimit, cleanText } from '@/lib/request-security';
import { PAYFAST_HOLD_MINUTES } from '@/lib/booking-holds';

/**
 * POST { reference } — the customer cancelled on PayFast and came back.
 *
 * Their booking stops holding its places, hut or table (and any voucher
 * balance) straight away instead of at the end of the PayFast hold, so other
 * customers can book them. "Retry PayFast payment" wins them back if they are
 * still free (the PayFast form re-checks availability).
 *
 * Only an online booking that is unpaid, has no payment or proof and is on a
 * PayFast-length hold is released: never an EFT booking (held for days), a
 * booking staff made, or one with a payment PayFast may still be confirming.
 * A payment that arrives later is still recorded and re-checked as usual.
 * Always answers { success: true } so references cannot be probed.
 */
export async function POST(request: Request) {
  try {
    if (!(await checkRateLimit(request, 'payfast-cancel', 10, 60))) return NextResponse.json({ success: true });
    const body = await request.json().catch(() => ({}));
    const reference = cleanText(body.reference, 80);
    if (!reference) return NextResponse.json({ success: true });

    const { data: booking, error } = await supabase
      .from('bookings')
      .select('id, status, expires_at, sold_by, payment_method, attention_reason, voucher_credit_id, deleted_at, payments(status), payment_proofs(status)')
      .eq('reference', reference)
      .maybeSingle();
    if (error) throw error;
    if (!booking || booking.status !== 'UNPAID' || booking.deleted_at || booking.sold_by || booking.payment_method || booking.attention_reason) return NextResponse.json({ success: true });
    if ((booking.payments || []).some(payment => payment.status !== 'VOID')) return NextResponse.json({ success: true });
    if ((booking.payment_proofs || []).some(proof => proof.status === 'PENDING')) return NextResponse.json({ success: true });
    const holdEnds = booking.expires_at ? new Date(booking.expires_at).getTime() : 0;
    const now = Date.now();
    // Already released, or a longer (EFT) hold: leave it.
    if (holdEnds <= now || holdEnds > now + (PAYFAST_HOLD_MINUTES + 1) * 60 * 1000) return NextResponse.json({ success: true });

    const releasedAt = new Date(now).toISOString();
    const { error: updateError } = await supabase.from('bookings')
      .update({ expires_at: releasedAt })
      .eq('id', booking.id).eq('status', 'UNPAID').gt('expires_at', releasedAt);
    if (updateError) throw updateError;
    if (booking.voucher_credit_id) {
      const { error: voucherError } = await supabase.rpc('release_expired_booking_vouchers', { p_credit_id: booking.voucher_credit_id });
      if (voucherError) console.error('Could not release the voucher of a cancelled PayFast checkout', voucherError);
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('PayFast cancel release failed', error);
    return NextResponse.json({ success: true });
  }
}
