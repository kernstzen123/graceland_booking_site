import 'server-only';
import { supabase } from '@/lib/supabase';
import { verifyQrToken } from '@/lib/qr-token';
import { BOOKING_CARD_SELECT, bookingIsActive, buildBookingCard, type BookingCard, type BookingCardRow } from '@/lib/booking-card';
import { generateTicketsAndSendEmail } from '@/lib/ticketing';
import { bestScanMatch, readScanClaims, scannedToken, MIN_DAMAGED_CODE_LENGTH } from '@/lib/handheld-scanner';
import { johannesburgToday } from '@/lib/opening-rules';

/**
 * Finding the booking behind whatever the gate scanned or typed: the booking's
 * own QR code, an older per-person ticket QR code (it opens the whole booking),
 * a ticket ID (TKT-…) or a booking reference (BK-…). Meal vouchers are told
 * apart so the scanner can redeem them as before.
 *
 * Every QR code ever emailed keeps opening its booking: a ticket code whose
 * ticket was replaced (the booking was edited) or that was signed for an older
 * visit date (the booking was moved) still opens the booking it was signed for.
 * Its signature proves which booking that is; whether anyone can be checked in
 * is then decided by the booking itself (its current date and status).
 */
export type ScanTarget = { bookingId: string } | { mealUid: string; mealToken?: string } | { error: string };

/** The signed code inside a scanned value (see scannedToken). */
export function tokenFromScan(value: string) {
  return scannedToken(value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 1000;

/** Every row of a query, a page at a time (the database returns at most 1000 rows per request). */
async function allRows<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) return rows;
  }
}

type Candidate = { token: string | null; target: { bookingId: string } | { mealUid: string; mealToken: string } };

/**
 * A handheld scan that is not exactly any issued code: usually a character or two
 * changed on the way in (see handheld-scanner.ts). It is compared with the codes
 * issued for today's bookings and meal vouchers, and with those of the booking it
 * names if that part came through readable. Only codes this system issued can
 * match, and only when nearly every character agrees, so a made-up code opens
 * nothing.
 */
export async function recoverScannedCode(token: string): Promise<Exclude<ScanTarget, { error: string }> | null> {
  if (token.length < MIN_DAMAGED_CODE_LENGTH) return null;
  const today = johannesburgToday();
  const named = readScanClaims(token)?.bid;
  const bookingIds = typeof named === 'string' && UUID.test(named) ? [named] : [];
  const [bookings, tickets, meals] = await Promise.all([
    allRows<{ id: string; qr_token: string | null }>((from, to) => supabase.from('bookings').select('id,qr_token').eq('visit_date', today).range(from, to)),
    allRows<{ booking_id: string; qr_token: string | null }>((from, to) => supabase.from('tickets').select('booking_id,qr_token').eq('visit_date', today).range(from, to)),
    allRows<{ meal_uid: string; qr_token: string | null }>((from, to) => supabase.from('meal_vouchers').select('meal_uid,qr_token').eq('visit_date', today).range(from, to)),
  ]);
  for (const id of bookingIds) {
    const [booking, bookingTickets, bookingMeals] = await Promise.all([
      allRows<{ id: string; qr_token: string | null }>((from, to) => supabase.from('bookings').select('id,qr_token').eq('id', id).range(from, to)),
      allRows<{ booking_id: string; qr_token: string | null }>((from, to) => supabase.from('tickets').select('booking_id,qr_token').eq('booking_id', id).range(from, to)),
      allRows<{ meal_uid: string; qr_token: string | null }>((from, to) => supabase.from('meal_vouchers').select('meal_uid,qr_token').eq('booking_id', id).range(from, to)),
    ]);
    bookings.push(...booking); tickets.push(...bookingTickets); meals.push(...bookingMeals);
  }
  const candidates: Candidate[] = [
    ...bookings.map(row => ({ token: row.qr_token, target: { bookingId: row.id } })),
    ...tickets.map(row => ({ token: row.qr_token, target: { bookingId: row.booking_id } })),
    ...meals.map(row => ({ token: row.qr_token, target: { mealUid: row.meal_uid, mealToken: row.qr_token || '' } })),
  ];
  const sameTarget = (a: Candidate['target'], b: Candidate['target']) => ('bookingId' in a && 'bookingId' in b && a.bookingId === b.bookingId) || ('mealUid' in a && 'mealUid' in b && a.mealUid === b.mealUid);
  const match = bestScanMatch(token, candidates, sameTarget);
  if (!match) return null;
  console.warn(`Recognised a handheld scan with ${match.edits} character(s) out of place (case and - / _ aside) as ${'bookingId' in match.target ? `booking ${match.target.bookingId}` : `meal voucher ${match.target.mealUid}`}`);
  return match.target;
}

export async function resolveScanCode(input: { token?: string; ticketUid?: string; reference?: string }): Promise<ScanTarget> {
  const token = input.token ? tokenFromScan(input.token) : '';
  if (token) {
    const claims = verifyQrToken(token, { ignoreExpiry: true });
    if (!claims) return (await recoverScannedCode(token)) || { error: 'This QR code is not valid.' };
    if (claims.type === 'meal') return { mealUid: claims.tid };
    if (claims.type === 'booking') {
      const { data: booking, error } = await supabase.from('bookings').select('id,qr_token').eq('id', claims.bid).maybeSingle();
      if (error) throw error;
      if (!booking || booking.qr_token !== token) return { error: 'This booking QR code is not recognised. Search for the booking by name or reference instead.' };
      return { bookingId: booking.id };
    }
    const { data: ticket, error } = await supabase.from('tickets').select('booking_id,ticket_uid').eq('qr_token', token).maybeSingle();
    if (error) throw error;
    if (ticket) {
      if (ticket.booking_id !== claims.bid || ticket.ticket_uid !== claims.tid) return { error: 'This QR code is not valid.' };
      return { bookingId: ticket.booking_id };
    }
    // Older meal voucher codes carry no type marker.
    const { data: meal, error: mealError } = await supabase.from('meal_vouchers').select('meal_uid').eq('qr_token', token).maybeSingle();
    if (mealError) throw mealError;
    if (meal) return { mealUid: meal.meal_uid };
    if (/^MEAL-/i.test(claims.tid)) return { error: 'This meal voucher is no longer valid.' };
    // A ticket code from an earlier email whose ticket was since replaced or re-signed: open the booking it was signed for.
    const { data: booking, error: bookingError } = await supabase.from('bookings').select('id').eq('id', claims.bid).maybeSingle();
    if (bookingError) throw bookingError;
    return booking ? { bookingId: booking.id } : { error: 'Booking not found.' };
  }
  const ticketUid = (input.ticketUid || '').trim().toUpperCase();
  if (ticketUid) {
    if (ticketUid.startsWith('MEAL-')) return { mealUid: ticketUid };
    const { data: ticket, error } = await supabase.from('tickets').select('booking_id').eq('ticket_uid', ticketUid).maybeSingle();
    if (error) throw error;
    return ticket ? { bookingId: ticket.booking_id } : { error: 'Ticket not found.' };
  }
  const reference = (input.reference || '').trim().toUpperCase();
  if (reference) {
    const { data: booking, error } = await supabase.from('bookings').select('id').eq('reference', reference).maybeSingle();
    if (error) throw error;
    return booking ? { bookingId: booking.id } : { error: 'Booking not found.' };
  }
  return { error: 'Scan a QR code, or enter a ticket ID or booking reference.' };
}

/** The booking card for the scanner, with when the group was last checked in. */
export async function loadBookingCard(bookingId: string): Promise<{ card: BookingCard; lastCheckInAt: string | null } | null> {
  const { data, error } = await supabase.from('bookings').select(BOOKING_CARD_SELECT).eq('id', bookingId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { data: scans, error: scansError } = await supabase.from('ticket_scans')
    .select('scanned_at,tickets!inner(booking_id)')
    .eq('tickets.booking_id', bookingId).eq('result_status', 'APPROVED')
    .order('scanned_at', { ascending: false }).limit(1);
  if (scansError) throw scansError;
  return { card: buildBookingCard(data as unknown as BookingCardRow), lastCheckInAt: scans?.[0]?.scanned_at || null };
}

/**
 * A booking that is still active but has no tickets yet (an unpaid booking staff
 * added before booking QR codes existed) gets its tickets now, without an email,
 * so its people can be checked in. Returns false when there is nothing to make.
 */
export async function ensureBookingTickets(bookingId: string): Promise<boolean> {
  const { data: booking, error } = await supabase.from('bookings').select('id,status,expires_at,deleted_at,voucher_issued,tickets(id)').eq('id', bookingId).maybeSingle();
  if (error) throw error;
  if (!booking || !bookingIsActive(booking) || (booking.tickets || []).length) return Boolean(booking?.tickets?.length);
  try {
    await generateTicketsAndSendEmail(bookingId, '', 'Customer', { sendEmail: false });
    return true;
  } catch (ticketError) {
    console.error(`Could not make tickets for booking ${bookingId} at the gate`, ticketError);
    return false;
  }
}

export type CheckInResult = { ok: boolean; reason: string | null; detail: string | null; checkedIn: string[]; used: number; total: number };

/** Check in `count` of a booking's people (the next unused tickets), in one step in the database. */
export async function checkInBooking(bookingId: string, count: number, userId: string, deviceId: string | null): Promise<CheckInResult> {
  const { data, error } = await supabase.rpc('check_in_booking', { p_booking_id: bookingId, p_count: count, p_scanned_by: userId, p_device_id: deviceId });
  if (error) {
    if (error.code === 'PGRST202') throw new Error('The scanner needs the latest database update (supabase/migrations/20261017_booking_qr_checkin.sql).');
    throw error;
  }
  const row = (Array.isArray(data) ? data[0] : data) as { ok: boolean; reason: string | null; detail: string | null; checked_in: string[] | null; used: number; total: number } | null;
  if (!row) throw new Error('check_in_booking returned no result');
  return { ok: row.ok, reason: row.reason, detail: row.detail, checkedIn: row.checked_in || [], used: Number(row.used) || 0, total: Number(row.total) || 0 };
}
