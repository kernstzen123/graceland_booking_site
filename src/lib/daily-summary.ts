/**
 * The daily summary sheet: one line per booking for a visit date (paid, and
 * unpaid ones that still hold their places),
 * grouped into the day's birthday-party time slots and the day visitors.
 * Walk-in gate sales are not bookings and are left out.
 */
import { compareSpots } from '@/lib/seating';
import { staffNoteText } from '@/lib/booking-edit';
import { isImportedPaymentRow, type PaymentState, type PaymentSummary } from '@/lib/imported-payments';

export type SummaryItem = { quantity: number; metadata?: { itemId?: string; name?: string; party?: boolean; isPerson?: boolean } | null };
export type SummaryBooking = {
  party_slot: string | null;
  total_amount: number;
  /** PAID / CONFIRMED, or UNPAID / PAYMENT_PENDING for a booking still waiting for (the rest of) its payment. */
  status?: string | null;
  /** 'IMPORTED' for bookings copied from the booking book (paid outside the system). */
  payment_method?: string | null;
  /** What an online, office or gate booking was charged when it was paid (its total less any voucher). */
  amount_due?: number | null;
  voucher_amount_used?: number | null;
  /** Booking notes (system marker lines such as WALK_IN are left out of the sheet). */
  notes?: string | null;
  /** Payments on the booking; for an imported booking, the payments staff recorded on it. */
  payments?: Array<{ amount: number | string; status: string; provider_reference?: string | null }> | null;
  customers?: { first_name?: string | null; last_name?: string | null } | Array<{ first_name?: string | null; last_name?: string | null }> | null;
  booking_items?: SummaryItem[] | null;
  booking_spots?: Array<{ venue_spots?: { number: string; type: string } | Array<{ number: string; type: string }> | null }> | null;
};

export type SummaryCounts = { children: number; toddlers: number; infants: number; adults: number; pensioners: number };
export type SummaryRow = SummaryCounts & { time: string; client: string; total: number; meals: string; seating: string; paid: number; imported: boolean; unpaid: boolean; owing: number; notes: string };
export type SummarySection = { slot: string; rows: SummaryRow[] };
export type DailySummary = { parties: SummarySection[]; dayVisitors: SummaryRow[] };

const first = <T,>(value: T | T[] | null | undefined) => (Array.isArray(value) ? value[0] : value) ?? undefined;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** "09:30–11:30" → "09:30". */
export const slotStart = (slot: string) => slot.split(/[–-]/)[0].trim();

function countItems(items: SummaryItem[]) {
  const counts: SummaryCounts = { children: 0, toddlers: 0, infants: 0, adults: 0, pensioners: 0 };
  let hotdogs = 0;
  let partyPacks = 0;
  for (const item of items) {
    const quantity = Number(item.quantity) || 0;
    const meta = item.metadata || {};
    const id = meta.itemId || '';
    const name = (meta.name || '').toLowerCase();
    if (meta.party) {
      if (name.includes('party pack')) partyPacks += quantity;
      // The party package line is priced per child; the children are counted on their entrance lines.
      else if (name.startsWith('kiddy party')) { if (name.includes('hotdog')) hotdogs += quantity; }
      else if (name.includes('adult')) counts.adults += quantity;
      else if (name.includes('child')) counts.children += quantity;
    } else if (id.endsWith('-infant')) counts.infants += quantity;
    else if (id.endsWith('-toddler')) counts.toddlers += quantity;
    else if (id.endsWith('-child')) counts.children += quantity;
    else if (id.endsWith('-adult')) counts.adults += quantity;
    else if (id.endsWith('-pensioner')) counts.pensioners += quantity;
  }
  const meals = [hotdogs ? plural(hotdogs, 'hotdog') : '', partyPacks ? plural(partyPacks, 'party pack') : ''].filter(Boolean).join(', ');
  return { counts, meals };
}

/** What a booking has paid and still owes (shared by the daily summary and the gate scanner). */
export type BookingPayment = { total: number; paid: number; owing: number; unpaid: boolean; imported: boolean };
export type PaymentFields = Pick<SummaryBooking, 'total_amount' | 'status' | 'payment_method' | 'amount_due' | 'voucher_amount_used' | 'payments'>;

/** True when the booking has payment lines and every one was recorded by staff on the booking details page. */
const handRecordedOnly = (booking: PaymentFields) => Boolean(booking.payments?.length) && booking.payments!.every(isImportedPaymentRow);

export function bookingPayment(booking: PaymentFields): BookingPayment {
  // Imported bookings were paid (or part-paid) outside the system: only the payments recorded on them count.
  // Any other booking was paid its amount due, or more if staff recorded payments on it after it was edited;
  // it only owes something when its total went up after it was paid.
  const imported = booking.payment_method === 'IMPORTED';
  // A booking that is not paid yet has only the payments recorded on it (e.g. a deposit) and owes the rest.
  const unpaid = Boolean(booking.status) && !['PAID', 'CONFIRMED'].includes(booking.status as string);
  // A booking whose payment lines were all recorded by staff (e.g. a deposit and then the rest) was paid
  // exactly those payments, so removing one leaves it owing again.
  const handRecorded = handRecordedOnly(booking);
  const cents = (value: number) => Math.round(value * 100) / 100;
  const total = Number(booking.total_amount) || 0;
  const recorded = cents((booking.payments || []).filter(payment => payment.status === 'COMPLETE').reduce((sum, payment) => sum + Number(payment.amount), 0));
  const toPay = Math.max(0, total - (Number(booking.voucher_amount_used) || 0));
  const owing = imported ? Math.max(0, cents(total - recorded))
    : unpaid || handRecorded ? Math.max(0, cents(toPay - recorded))
      : Math.max(0, cents(toPay - Math.max(Number(booking.amount_due ?? toPay) || 0, recorded)));
  const paid = imported || unpaid || handRecorded ? recorded : cents(total - owing);
  return { total, paid, owing, unpaid, imported };
}

/**
 * The balance on the booking details page, by the same rule as bookingPayment:
 * `total` is what the customer pays in money (the booking total less any
 * voucher), `paid` the money received, `outstanding` what is still owed. A paid
 * online, office or gate booking was paid its amount due even when no payment
 * line was recorded for it (e.g. bookings paid before payments were recorded).
 */
export function bookingBalance(booking: PaymentFields): PaymentSummary {
  const cents = (value: number) => Math.round(value * 100) / 100;
  const { owing, unpaid, imported } = bookingPayment(booking);
  const total = cents(Math.max(0, (Number(booking.total_amount) || 0) - (Number(booking.voucher_amount_used) || 0)));
  const recorded = cents((booking.payments || []).filter(payment => payment.status === 'COMPLETE').reduce((sum, payment) => sum + Number(payment.amount), 0));
  const paid = imported || unpaid || handRecordedOnly(booking) ? recorded : Math.max(recorded, cents(total - owing));
  const overpaid = cents(Math.max(0, paid - total));
  const state: PaymentState = paid <= 0 && total > 0 ? 'UNPAID' : overpaid > 0 ? 'OVERPAID' : owing > 0 ? 'PARTIAL' : 'PAID';
  return { total, paid, outstanding: owing, overpaid, state };
}

function toRow(booking: SummaryBooking): SummaryRow {
  const customer = first(booking.customers);
  const { counts, meals } = countItems(booking.booking_items || []);
  const { paid, owing, unpaid, imported } = bookingPayment(booking);
  const spots = (booking.booking_spots || []).map(row => first(row.venue_spots)).filter((spot): spot is { number: string; type: string } => Boolean(spot?.number));
  return {
    time: booking.party_slot ? slotStart(booking.party_slot) : 'DV',
    client: [customer?.first_name, customer?.last_name].filter(Boolean).join(' ').trim() || 'Guest',
    total: counts.children + counts.toddlers + counts.infants + counts.adults + counts.pensioners,
    ...counts,
    meals,
    seating: spots.sort(compareSpots).map(spot => spot.number).join(', '),
    paid,
    imported,
    unpaid,
    owing,
    notes: staffNoteText(booking.notes),
  };
}

/**
 * Group a day's bookings. `slots` are the party slots offered on that day
 * (shown even when empty); a booking in any other slot still gets its own section.
 */
export function buildDailySummary(bookings: SummaryBooking[], slots: readonly string[]): DailySummary {
  const sections = new Map<string, SummaryRow[]>(slots.map(slot => [slot, []]));
  const dayVisitors: SummaryRow[] = [];
  for (const booking of bookings) {
    const row = toRow(booking);
    if (!booking.party_slot) { dayVisitors.push(row); continue; }
    if (!sections.has(booking.party_slot)) sections.set(booking.party_slot, []);
    sections.get(booking.party_slot)!.push(row);
  }
  const byClient = (a: SummaryRow, b: SummaryRow) => a.client.localeCompare(b.client);
  return {
    parties: [...sections.entries()].sort((a, b) => slotStart(a[0]).localeCompare(slotStart(b[0]))).map(([slot, rows]) => ({ slot, rows: rows.sort(byClient) })),
    dayVisitors: dayVisitors.sort(byClient),
  };
}
