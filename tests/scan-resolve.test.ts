import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBookingQrToken, createQrToken } from '@/lib/qr-token';

const BOOKING = '11111111-1111-4111-8111-111111111111';

/** resolveScanCode against an in-memory copy of the tables it reads. */
async function resolveWith(tables: Record<string, Array<Record<string, unknown>>>, input: { token?: string; ticketUid?: string; reference?: string }) {
  vi.doMock('@/lib/supabase', () => ({
    supabase: {
      from: (table: string) => {
        const filters: Array<[string, unknown]> = [];
        const chain = {
          select: () => chain,
          eq: (column: string, value: unknown) => { filters.push([column, value]); return chain; },
          maybeSingle: () => Promise.resolve({ data: (tables[table] || []).find(row => filters.every(([column, value]) => row[column] === value)) || null, error: null }),
          range: (from: number, to: number) => Promise.resolve({ data: (tables[table] || []).filter(row => filters.every(([column, value]) => row[column] === value)).slice(from, to + 1), error: null }),
        };
        return chain;
      },
    },
  }));
  vi.resetModules();
  const { resolveScanCode } = await import('@/lib/booking-scan');
  return resolveScanCode(input);
}

afterEach(() => { vi.doUnmock('@/lib/supabase'); });

describe('QR codes already sent keep opening their booking', () => {
  const ticketToken = createQrToken(BOOKING, 'TKT-AAAA1111', '2099-12-31');
  const url = (token: string) => `https://www.gracelandvenuespaarl.co.za/admin/scanner?token=${encodeURIComponent(token)}`;

  it('the booking QR code', async () => {
    const token = createBookingQrToken(BOOKING, 'BK-2026-ABCD1234', '2099-12-31');
    expect(await resolveWith({ bookings: [{ id: BOOKING, qr_token: token }] }, { token: url(token) })).toEqual({ bookingId: BOOKING });
  });

  it('an older per-person ticket QR code (from before one QR per booking)', async () => {
    expect(await resolveWith({ tickets: [{ booking_id: BOOKING, ticket_uid: 'TKT-AAAA1111', qr_token: ticketToken }] }, { token: url(ticketToken) })).toEqual({ bookingId: BOOKING });
  });

  it('a ticket code whose ticket was replaced when staff edited the booking', async () => {
    expect(await resolveWith({ tickets: [], bookings: [{ id: BOOKING, qr_token: null }] }, { token: url(ticketToken) })).toEqual({ bookingId: BOOKING });
  });

  it('a ticket code signed for an older visit date (the booking was moved)', async () => {
    const oldDate = createQrToken(BOOKING, 'TKT-AAAA1111', '2020-01-01');
    expect(await resolveWith({ tickets: [], bookings: [{ id: BOOKING }] }, { token: url(oldDate) })).toEqual({ bookingId: BOOKING });
  });

  it('a ticket ID or booking reference typed in', async () => {
    expect(await resolveWith({ tickets: [{ booking_id: BOOKING, ticket_uid: 'TKT-AAAA1111' }] }, { ticketUid: 'tkt-aaaa1111' })).toEqual({ bookingId: BOOKING });
    expect(await resolveWith({ bookings: [{ id: BOOKING, reference: 'BK-2026-ABCD1234' }] }, { reference: 'bk-2026-abcd1234' })).toEqual({ bookingId: BOOKING });
  });

  it('meal vouchers still go to the kitchen redemption', async () => {
    const meal = createQrToken(BOOKING, 'MEAL-AB12', '2099-12-31', 'meal');
    expect(await resolveWith({}, { token: url(meal) })).toEqual({ mealUid: 'MEAL-AB12' });
  });

  it('a forged or altered code is refused', async () => {
    const [payload, signature] = ticketToken.split('.');
    const otherBooking = Buffer.from(Buffer.from(payload, 'base64url').toString().replace(BOOKING, '22222222-2222-4222-8222-222222222222')).toString('base64url');
    expect(await resolveWith({ bookings: [{ id: '22222222-2222-4222-8222-222222222222' }] }, { token: `${otherBooking}.${signature}` })).toEqual({ error: 'This QR code is not valid.' });
  });

  it('a code for a booking that no longer exists says so', async () => {
    expect(await resolveWith({ tickets: [], bookings: [] }, { token: ticketToken })).toEqual({ error: 'Booking not found.' });
  });
});

describe('a handheld scan with a character or two changed on the way in still opens its booking', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg' }).format(new Date());
  const url = (token: string) => `https://www.gracelandvenuespaarl.co.za/admin/scanner?token=${encodeURIComponent(token)}`;
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const bookingToken = createBookingQrToken(BOOKING, 'BK-2026-ABCD1234', today);
  const otherToken = createBookingQrToken(OTHER, 'BK-2026-ZZZZ9999', today);
  const tables = () => ({ bookings: [{ id: BOOKING, visit_date: today, qr_token: bookingToken }, { id: OTHER, visit_date: today, qr_token: otherToken }], tickets: [], meal_vouchers: [] });
  /** What a missed Shift does: the capitals in a stretch of the code arrive as small letters, and _ as -. */
  const slipShift = (token: string, from: number, length: number) => token.slice(0, from) + token.slice(from, from + length).toLowerCase().replace(/_/g, '-') + token.slice(from + length);
  const dropAt = (token: string, index: number) => token.slice(0, index) + token.slice(index + 1);
  const firstCapitalAfter = (token: string, from: number) => from + token.slice(from).search(/[A-Z]/);

  it('capitals that arrived as small letters, in the details or in the signature', async () => {
    const inDetails = slipShift(bookingToken, 20, 40);
    const inSignature = slipShift(bookingToken, bookingToken.indexOf('.') + 1, 43);
    expect(inDetails).not.toBe(bookingToken);
    expect(await resolveWith(tables(), { token: url(inDetails) })).toEqual({ bookingId: BOOKING });
    expect(await resolveWith(tables(), { token: url(inSignature) })).toEqual({ bookingId: BOOKING });
  });

  it('the whole code in the wrong case, with the link part changed too', async () => {
    expect(await resolveWith(tables(), { token: url(bookingToken).toUpperCase() })).toEqual({ bookingId: BOOKING });
    expect(await resolveWith(tables(), { token: url(bookingToken).replace(':', ';').replace('?', '/') })).toEqual({ bookingId: BOOKING });
  });

  it('a few characters missing', async () => {
    const one = dropAt(bookingToken, firstCapitalAfter(bookingToken, 30));
    const three = dropAt(dropAt(dropAt(bookingToken, 150), 100), 50);
    expect(await resolveWith(tables(), { token: url(one) })).toEqual({ bookingId: BOOKING });
    expect(await resolveWith(tables(), { token: url(three) })).toEqual({ bookingId: BOOKING });
  });

  it('an older per-person ticket code, and a meal voucher', async () => {
    const ticketToken = createQrToken(BOOKING, 'TKT-AAAA1111', today);
    const meal = createQrToken(BOOKING, 'MEAL-AB12', today, 'meal');
    const withTicket = { ...tables(), tickets: [{ booking_id: BOOKING, ticket_uid: 'TKT-AAAA1111', visit_date: today, qr_token: ticketToken }] };
    const withMeal = { ...tables(), meal_vouchers: [{ booking_id: BOOKING, meal_uid: 'MEAL-AB12', visit_date: today, qr_token: meal }] };
    expect(await resolveWith(withTicket, { token: url(slipShift(ticketToken, 60, 60)) })).toEqual({ bookingId: BOOKING });
    expect(await resolveWith(withMeal, { token: url(slipShift(meal, 60, 60)) })).toEqual({ mealUid: 'MEAL-AB12', mealToken: meal });
  });

  it('a booking on another day, found through the booking the code names', async () => {
    const later = createBookingQrToken(BOOKING, 'BK-2026-ABCD1234', '2099-12-31');
    const damaged = slipShift(later, later.indexOf('.') + 1, 43);
    expect(await resolveWith({ bookings: [{ id: BOOKING, visit_date: '2099-12-31', qr_token: later }], tickets: [], meal_vouchers: [] }, { token: url(damaged) })).toEqual({ bookingId: BOOKING });
  });

  it('still refuses codes that were not issued, or are too far from any issued code', async () => {
    const signedButNotIssued = createBookingQrToken(BOOKING, 'BK-2026-ABCD1234', today);
    expect(await resolveWith(tables(), { token: url(signedButNotIssued) })).toMatchObject({ error: expect.stringContaining('not recognised') });
    const madeUp = `${signedButNotIssued.split('.')[0]}.${'A'.repeat(43)}`;
    expect(await resolveWith(tables(), { token: url(madeUp) })).toEqual({ error: 'This QR code is not valid.' });
    const fourMissing = dropAt(dropAt(dropAt(dropAt(bookingToken, 200), 150), 100), 50);
    expect(await resolveWith(tables(), { token: url(fourMissing) })).toEqual({ error: 'This QR code is not valid.' });
    const [payload, signature] = bookingToken.split('.');
    const otherBooking = Buffer.from(Buffer.from(payload, 'base64url').toString().replace(BOOKING, OTHER)).toString('base64url');
    expect(await resolveWith(tables(), { token: `${otherBooking}.${signature}` })).toEqual({ error: 'This QR code is not valid.' });
  });
});
