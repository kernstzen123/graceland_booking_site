import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import { requireAdmin, AdminAuthError } from '@/lib/admin-auth';
import { verifyQrToken } from '@/lib/qr-token';
import { recoverScannedCode, tokenFromScan } from '@/lib/booking-scan';

export async function POST(request: Request) {
  try {
    const { user } = await requireAdmin(request, ['ADMIN', 'MANAGER', 'SCANNER']);

    const body = await request.json();
    const { token } = body;

    if (!token) return NextResponse.json({ error: 'Token is required' }, { status: 400 });

    let mealUid = token;
    
    // Check if it's a full QR token
    if (typeof token === 'string' && token.includes('.')) {
      let claims = verifyQrToken(tokenFromScan(token));
      // A handheld scan with a character or two changed on the way in: the voucher's issued code, when it is recognised.
      if (!claims) {
        const recovered = await recoverScannedCode(tokenFromScan(token));
        if (recovered && 'mealUid' in recovered && recovered.mealToken) claims = verifyQrToken(recovered.mealToken);
      }
      if (!claims) {
        return NextResponse.json({ error: 'Invalid or expired QR code' }, { status: 400 });
      }
      if (claims.type === 'booking') return NextResponse.json({ error: 'This is a booking QR code: scan it at the entrance, not for a meal' }, { status: 400 });
      mealUid = claims.tid;
    }

    const { data: result, error: rpcError } = await supabase.rpc('redeem_meal_voucher', {
      p_meal_uid: mealUid,
      p_scanned_by: user.id
    });

    if (rpcError) throw rpcError;

    const row = Array.isArray(result) ? result[0] : result;
    if (!row) throw new Error('No response from database');

    return NextResponse.json({
      success: row.ok,
      message: row.error_message,
      status: row.status,
      details: {
         meal_name: row.meal_name,
      }
    });

  } catch (error) {
    if (error instanceof AdminAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('Meal voucher redeem error', error);
    return NextResponse.json({ error: 'Could not redeem the meal voucher. Please try again.' }, { status: 500 });
  }
}
