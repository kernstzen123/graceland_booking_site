import { NextResponse } from 'next/server';
import { AdminAuthError, requireAdmin, writeAudit } from '@/lib/admin-auth';
import { supabase } from '@/lib/supabase';
import { emailTicketsOnce, generateTicketsAndSendEmail, resignBookingQrCodes } from '@/lib/ticketing';
import { recordNotificationFailure } from '@/lib/voucher-email';
import { archiveBooking, expireOnlineUnpaidBookings, FORCEABLE_FAILURES, setBookingPaymentStatus, STAFF_HOLD_UNTIL } from '@/lib/booking-holds';
import { BookingEditError, editedNotes, linesChanged, parseEditedItems, seatsNeeded, type StoredLine } from '@/lib/booking-edit';
import { spotLabel } from '@/lib/seating';
import { importedPaymentReference, ImportedPaymentError, isImportedPaymentRow, IMPORTED_PAYMENT_METHODS, outstandingAfterPayments, parseImportedPayment, paymentTimestamp, VOID_PAYMENT_STATUS } from '@/lib/imported-payments';
import { johannesburgToday } from '@/lib/opening-rules';
import { getPartySlots } from '@/lib/parties';
import { IMPORTED_NOTE } from '@/lib/staff-bookings';
import { bookingBalance } from '@/lib/daily-summary';

const DETAIL_FIELDS = 'id,reference,visit_date,party_slot,status,payment_method,payment_choice,total_amount,people_count,created_at,expires_at,notes,refunded_at,voucher_issued,voucher_amount_used,amount_due,deleted_at,delete_reason,attention_reason,attention_at,customers(first_name,last_name,email,phone),booking_items(id,quantity,price_per_unit,subtotal,metadata,packages(name),huts(name)),booking_spots(spot_id,venue_spots(number,type)),payments(id,amount,method,status,provider_reference,created_at),payment_proofs(id,file_url,status,admin_notes,uploaded_at,verified_at),tickets(id,ticket_uid,qr_token,status,visit_date,issued_at)';
const STATUS_FILTERS = ['PAID', 'PENDING', 'CANCELLED', 'FAILED', 'ATTENTION', 'DELETED'];
const ACTIONS = ['resend_tickets', 'delete', 'purge', 'update', 'mark_paid', 'cancel_ticket', 'resolve_attention', 'add_payment', 'void_payment'];
const isImportedBooking = (booking: { reference?: string | null; payment_method?: string | null }) => String(booking.reference || '').toUpperCase().startsWith('IM-') || booking.payment_method === 'IMPORTED';
const PAGE_SIZE = 50;

/** Staff notes for the audit log: single line, at most 300 characters. */
function cleanReason(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : '';
}

/**
 * GET ?id=… — one booking with everything the detail panel shows.
 * GET ?q=&status=&date=&page= — one page of slim rows for the list, searched and
 * filtered in the database (reference, customer name or email, or ticket ID).
 */
export async function GET(request: Request) {
  try {
    await requireAdmin(request, ['ADMIN', 'MANAGER']);
    const params = new URL(request.url).searchParams;

    const id = params.get('id');
    if (id) {
      const { data, error } = await supabase.from('bookings').select(DETAIL_FIELDS).eq('id', id).maybeSingle();
      if (error) throw error;
      if (!data) return NextResponse.json({ success: false, error: 'Booking not found' }, { status: 404 });
      return NextResponse.json({ success: true, booking: data });
    }

    // Online bookings left unpaid for 24 hours are deleted before the list is shown.
    await expireOnlineUnpaidBookings();
    const query = params.get('q')?.trim().slice(0, 100) || null;
    const status = params.get('status')?.toUpperCase() || '';
    const date = params.get('date') || '';
    const page = Math.max(1, Math.min(10000, Number.parseInt(params.get('page') || '1', 10) || 1));
    const { data, error } = await supabase.rpc('admin_search_bookings', {
      p_query: query,
      p_status: STATUS_FILTERS.includes(status) ? status : null,
      p_visit_date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
      p_limit: PAGE_SIZE,
      p_offset: (page - 1) * PAGE_SIZE,
    });
    if (error) {
      if (error.code === 'PGRST202') return NextResponse.json({ success: false, error: 'The bookings list needs the latest database migration (supabase/migrations/20260927_security_hardening.sql).' }, { status: 500 });
      throw error;
    }
    const rows = (data || []) as Array<{ id: string; reference: string; visit_date: string; status: string; payment_method: string | null; total_amount: number; people_count: number; voucher_issued: boolean; created_at: string; first_name: string | null; last_name: string | null; email: string | null; attention_reason?: string | null; deleted_at?: string | null; total_count: number }>;
    // The list shows whether each unpaid booking still holds its places, hut or table, and how the customer chose to pay.
    const holds = new Map<string, { expires_at: string | null; payment_choice: string | null }>();
    if (rows.length) {
      const { data: holdRows, error: holdError } = await supabase.from('bookings').select('id,expires_at,payment_choice').in('id', rows.map(row => row.id));
      if (holdError) throw holdError;
      (holdRows || []).forEach(row => holds.set(row.id, { expires_at: row.expires_at, payment_choice: row.payment_choice }));
    }
    return NextResponse.json({
      success: true,
      page,
      pageSize: PAGE_SIZE,
      total: rows.length ? Number(rows[0].total_count) : 0,
      bookings: rows.map(row => ({
        id: row.id, reference: row.reference, visit_date: row.visit_date, status: row.status, payment_method: row.payment_method,
        total_amount: row.total_amount, people_count: row.people_count, voucher_issued: row.voucher_issued, created_at: row.created_at,
        attention_reason: row.attention_reason || null, deleted_at: row.deleted_at || null, expires_at: holds.get(row.id)?.expires_at ?? null,
        payment_choice: holds.get(row.id)?.payment_choice ?? null,
        customers: { first_name: row.first_name, last_name: row.last_name, email: row.email },
      })),
    });
  } catch (error) {
    if (error instanceof AdminAuthError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    console.error('Admin bookings list error', error);
    return NextResponse.json({ success: false, error: 'Could not load bookings' }, { status: 500 });
  }
}

/**
 * POST { bookingId, action, reason?, ticketId?, force? }
 * Refunds are not handled here: they go through /api/admin/bookings/[id]/refund,
 * which only admins can use.
 */
export async function POST(request: Request) {
  try {
    const { user, role } = await requireAdmin(request, ['ADMIN', 'MANAGER']);
    const body = await request.json();
    const { bookingId, action, ticketId } = body || {};
    const reason = cleanReason(body?.reason);
    if (action === 'refund') return NextResponse.json({ success: false, error: 'Use "Voucher refund" on the booking. Only admins can issue refunds.' }, { status: 400 });
    if (typeof bookingId !== 'string' || !bookingId || !ACTIONS.includes(action)) return NextResponse.json({ success: false, error: 'Invalid booking action' }, { status: 400 });
    const { data: booking, error } = await supabase.from('bookings')
      .select('id,reference,status,total_amount,amount_due,payment_method,sold_by,expires_at,attention_reason,visit_date,customer_id,notes,people_count,voucher_amount_used,voucher_issued,deleted_at,party_slot,qr_token,customers(first_name,last_name,email,phone),tickets(id,ticket_uid,status,package_id),payments(id,amount,method,status,provider_reference),booking_spots(spot_id,venue_spots(number,type))')
      .eq('id', bookingId).maybeSingle();
    if (error) throw error;
    if (!booking) return NextResponse.json({ success: false, error: 'Booking not found' }, { status: 404 });
    const customer = Array.isArray(booking.customers) ? booking.customers[0] : booking.customers;
    const customerEmail = customer?.email || '';
    const customerName = [customer?.first_name, customer?.last_name].filter(Boolean).join(' ') || 'Customer';

    if (action === 'resend_tickets') {
      if (!['PAID', 'CONFIRMED'].includes(booking.status)) return NextResponse.json({ success: false, error: 'Tickets can only be sent for paid bookings' }, { status: 400 });
      if (!booking.tickets?.length) return NextResponse.json({ success: false, error: 'This booking has no tickets to send' }, { status: 400 });
      await generateTicketsAndSendEmail(booking.id, customerEmail, customerName);
      await writeAudit(user.id, 'RESEND_TICKETS', 'booking', booking.id, { reference: booking.reference });
      return NextResponse.json({ success: true, message: 'Ticket email sent' });
    }

    // Recording a payment taken by hand (cash, card or EFT at the office or gate),
    // e.g. what was paid on a booking imported from the booking book, or the
    // difference after a booking was edited. A paid booking stays PAID (its seats
    // and capacity stay held); the payments only change what it shows as paid
    // and outstanding. An unpaid booking (e.g. a deposit) stays unpaid until it
    // is paid in full.
    if (action === 'add_payment' || action === 'void_payment') {
      const auditPrefix = isImportedBooking(booking) ? '_IMPORTED' : '';
      const paid = ['PAID', 'CONFIRMED'].includes(booking.status);
      // An unpaid booking that still holds its places can take part-payments (e.g. a deposit). It stays
      // unpaid until the payments add up to the full amount, and is then marked paid.
      const holding = booking.status === 'PAYMENT_PENDING' || (booking.status === 'UNPAID' && Boolean(booking.expires_at) && new Date(booking.expires_at as string).getTime() > Date.now());
      if (booking.deleted_at || !(paid || holding) || booking.voucher_issued) return NextResponse.json({ success: false, error: 'This booking is cancelled, refunded or its reservation has lapsed, so its payments can no longer be changed.' }, { status: 400 });
      const payments = (booking.payments || []) as Array<{ id: string; amount: number; method: string; status: string; provider_reference: string | null }>;
      // Same balance as the booking details page shows (bookingBalance).
      const balanceWith = (lines: Array<{ amount: number | string; status: string; provider_reference?: string | null }>) => bookingBalance({ ...booking, payments: lines });
      const before = balanceWith(payments);

      if (action === 'add_payment') {
        let payment;
        try { payment = parseImportedPayment(body.payment, johannesburgToday()); } catch (inputError) {
          if (inputError instanceof ImportedPaymentError) return NextResponse.json({ success: false, error: inputError.message }, { status: 400 });
          throw inputError;
        }
        if (payment.amount > before.outstanding + 0.001 && body.allowOverpayment !== true) {
          return NextResponse.json({ success: false, overpayment: true, error: before.outstanding > 0 ? `That is more than the R${before.outstanding.toFixed(2)} still owed.` : 'This booking is already paid in full.' }, { status: 409 });
        }
        const { data: inserted, error: insertError } = await supabase.from('payments').insert({
          booking_id: booking.id, amount: payment.amount, method: payment.method, status: 'COMPLETE',
          provider_reference: importedPaymentReference(payment.note), created_at: paymentTimestamp(payment.paidOn),
        }).select('id').single();
        if (insertError) throw insertError;
        const after = balanceWith([...payments, { amount: payment.amount, status: 'COMPLETE', provider_reference: importedPaymentReference(payment.note) }]);
        await writeAudit(user.id, `RECORD${auditPrefix}_PAYMENT`, 'booking', booking.id, { reference: booking.reference, payment_id: inserted.id, amount: payment.amount, method: payment.method, paid_on: payment.paidOn, note: payment.note || null, paid_before: before.paid, paid_after: after.paid, outstanding_after: after.outstanding });
        const recorded = `R${payment.amount.toFixed(2)} ${IMPORTED_PAYMENT_METHODS[payment.method].toLowerCase()} payment recorded.`;
        if (paid) return NextResponse.json({ success: true, message: `${recorded} ${after.outstanding > 0 ? `R${after.outstanding.toFixed(2)} still owed.` : 'Paid in full.'}` });

        if (after.outstanding > 0) {
          // Money has been taken, so an online booking's payment window no longer applies: it keeps its places
          // until it is paid in full or an admin deals with it (a booking under proof review is held already).
          if (booking.status === 'UNPAID') {
            const { error: holdError } = await supabase.from('bookings').update({ expires_at: STAFF_HOLD_UNTIL }).eq('id', booking.id).eq('status', 'UNPAID');
            if (holdError) throw holdError;
          }
          return NextResponse.json({ success: true, message: `${recorded} R${after.outstanding.toFixed(2)} still owed; the booking stays unpaid until it is paid in full.` });
        }

        // Paid in full: confirm the booking and send the tickets, as "Mark paid" does (the payments are already recorded).
        const result = await setBookingPaymentStatus(booking.id, 'PAID', { paymentMethod: payment.method });
        if (!result.ok) {
          return NextResponse.json({ success: true, message: `${recorded} The booking is paid in full but could not be confirmed: ${result.detail || 'please try again'}. Use "Mark paid" to confirm it.` });
        }
        let emailSent = true;
        try {
          await emailTicketsOnce(booking.id, customerEmail, customerName);
        } catch (emailError) {
          emailSent = false;
          console.error(`Ticket email failed after ${booking.reference} was paid in full`, emailError);
          await recordNotificationFailure('booking', 'TICKETS_EMAIL_FAILED', customerEmail, booking.id, emailError);
        }
        await writeAudit(user.id, 'MARK_PAID', 'booking', booking.id, { reference: booking.reference, reason: 'Paid in full by recorded payments', force: false, previous_status: result.previousStatus, hold_reclaimed: result.reclaimed });
        return NextResponse.json({ success: true, message: `${recorded} Paid in full: the booking is now paid${emailSent ? ' and the tickets were emailed.' : ', but the ticket email could not be sent. Use "Resend tickets".'}` });
      }

      const target = payments.find(payment => payment.id === body.paymentId);
      if (!target) return NextResponse.json({ success: false, error: 'Payment not found on this booking.' }, { status: 404 });
      if (!isImportedPaymentRow(target) || target.status !== 'COMPLETE') return NextResponse.json({ success: false, error: 'Only payments recorded by hand can be removed.' }, { status: 400 });
      if (reason.length < 3) return NextResponse.json({ success: false, error: 'Enter a reason for removing this payment.' }, { status: 400 });
      const { data: voided, error: voidError } = await supabase.from('payments').update({ status: VOID_PAYMENT_STATUS })
        .eq('id', target.id).eq('booking_id', booking.id).eq('status', 'COMPLETE').select('id');
      if (voidError) throw voidError;
      if (!voided?.length) return NextResponse.json({ success: false, error: 'This payment was already removed. Refresh the booking.' }, { status: 409 });
      const after = balanceWith(payments.filter(payment => payment.id !== target.id));
      await writeAudit(user.id, `VOID${auditPrefix}_PAYMENT`, 'booking', booking.id, { reference: booking.reference, payment_id: target.id, amount: Number(target.amount), method: target.method, reason, paid_before: before.paid, paid_after: after.paid, outstanding_after: after.outstanding });
      return NextResponse.json({ success: true, message: `Payment removed. R${after.outstanding.toFixed(2)} now owed.` });
    }

    if (action === 'mark_paid') {
      if (reason.length < 3) return NextResponse.json({ success: false, error: 'Enter a reason for marking this booking as paid, e.g. how and when the money was received.' }, { status: 400 });
      const force = body.force === true;
      if (force && role !== 'ADMIN') return NextResponse.json({ success: false, error: 'Only admins can mark a booking paid when the day is full or its seating is taken.' }, { status: 403 });
      // Money already recorded (e.g. a PayFast payment that arrived after the
      // reservation expired) is not recorded a second time.
      // A part-payment (e.g. a deposit recorded by hand) only leaves the rest to record.
      const completedPayment = (booking.payments || []).find(payment => payment.status === 'COMPLETE');
      const remaining = outstandingAfterPayments(Number(booking.amount_due ?? booking.total_amount), booking.payments || []);
      const result = await setBookingPaymentStatus(booking.id, 'PAID', {
        paymentMethod: completedPayment ? booking.payment_method || completedPayment.method : 'ADMIN_OVERRIDE',
        force,
        payment: remaining > 0 ? { amount: remaining, reference: `ADMIN-${booking.id}` } : undefined,
      });
      if (!result.ok) {
        const forceable = Boolean(result.reason && FORCEABLE_FAILURES.has(result.reason));
        return NextResponse.json({
          success: false,
          error: forceable ? `${result.detail} ${role === 'ADMIN' ? 'You can still mark it paid if you accept this.' : 'Ask an admin to mark it paid.'}` : result.detail || 'The booking could not be marked paid.',
          capacityExceeded: forceable,
          canForce: forceable && role === 'ADMIN',
        }, { status: 409 });
      }
      let emailSent = true;
      try {
        await emailTicketsOnce(booking.id, customerEmail, customerName);
      } catch (emailError) {
        emailSent = false;
        console.error(`Ticket email failed after marking ${booking.reference} paid`, emailError);
        await recordNotificationFailure('booking', 'TICKETS_EMAIL_FAILED', customerEmail, booking.id, emailError);
      }
      await writeAudit(user.id, 'MARK_PAID', 'booking', booking.id, { reference: booking.reference, reason, force, previous_status: result.previousStatus, hold_reclaimed: result.reclaimed });
      return NextResponse.json({ success: true, emailSent, message: emailSent ? 'Booking marked paid and tickets issued' : 'Booking marked paid, but the ticket email could not be sent. Use "Resend tickets".' });
    }

    if (action === 'cancel_ticket') {
      if (!ticketId || !booking.tickets?.some(ticket => ticket.id === ticketId)) return NextResponse.json({ success: false, error: 'Ticket not found for this booking' }, { status: 404 });
      const { error: ticketError } = await supabase.from('tickets').update({ status: 'CANCELLED' }).eq('id', ticketId).eq('booking_id', booking.id).eq('status', 'VALID');
      if (ticketError) throw ticketError;
      await writeAudit(user.id, 'CANCEL_TICKET', 'ticket', ticketId, { booking_id: booking.id, reference: booking.reference, reason: reason || null });
      return NextResponse.json({ success: true, message: 'Ticket cancelled and invalidated' });
    }

    if (action === 'update') {
      const imported = isImportedBooking(booking);
      const paid = ['PAID', 'CONFIRMED'].includes(booking.status);
      // Unpaid bookings can be edited while they still hold their places (staff bookings always do;
      // an online booking whose payment window ran out does not, and is not revived by an edit).
      const holding = booking.status === 'PAYMENT_PENDING' || (booking.status === 'UNPAID' && Boolean(booking.expires_at) && new Date(booking.expires_at as string).getTime() > Date.now());
      if (booking.deleted_at || booking.voucher_issued || !(paid || holding)) {
        return NextResponse.json({ success: false, error: 'This booking is cancelled, refunded or deleted, so it can no longer be edited.' }, { status: 400 });
      }
      const text = (value: unknown, max: number) => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');
      const edit = body.edit || {};
      const updates: Record<string, unknown> = {};
      const fail = (message: string, status = 400) => NextResponse.json({ success: false, error: message }, { status });

      // ── Check everything first; nothing is saved until all of it is valid ──
      let visitDate = booking.visit_date as string;
      if (edit.visit_date !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(edit.visit_date))) return fail('Enter a valid visit date.');
        visitDate = String(edit.visit_date);
        if (visitDate !== booking.visit_date) updates.visit_date = visitDate;
      }
      const dateChanged = visitDate !== booking.visit_date;

      // Items: chosen from the price list (see EDITABLE_ITEMS), so names, ticket codes and the
      // party/person flags match online bookings and are counted the same everywhere.
      const { data: storedItems, error: itemsError } = await supabase.from('booking_items').select('id,quantity,price_per_unit,metadata').eq('booking_id', booking.id);
      if (itemsError) throw itemsError;
      const existingLines = (storedItems || []) as StoredLine[];

      // Party time slot: a party (it has a slot, or party lines from an older import) can be moved to
      // another slot on its date. Its hut is checked for the new time when the seats are saved below.
      const currentSlot = (booking.party_slot as string | null) || null;
      const isParty = Boolean(currentSlot) || existingLines.some(line => line.metadata?.party === true);
      let partySlot = currentSlot;
      if (isParty && edit.party_slot !== undefined) {
        const requested = typeof edit.party_slot === 'string' ? edit.party_slot.trim() : '';
        if (requested) partySlot = requested;
        else if (currentSlot) return fail('Choose a party time slot.');
      }
      const slotChanged = partySlot !== currentSlot;
      if (isParty && partySlot && (slotChanged || dateChanged)) {
        const slots: string[] = [...getPartySlots(visitDate)];
        if (!slots.includes(partySlot)) {
          return fail(slots.length ? `${partySlot} is not a party time slot on ${visitDate}. Choose one of: ${slots.join(', ')}.` : `There are no party time slots on ${visitDate}. Choose another date.`);
        }
      }
      if (slotChanged) updates.party_slot = partySlot;

      let lines;
      try { lines = Array.isArray(edit.items) ? parseEditedItems(edit.items, existingLines, partySlot) : null; }
      catch (editError) { if (editError instanceof BookingEditError) return fail(editError.message); throw editError; }
      const itemsChanged = lines ? linesChanged(lines, existingLines) : false;

      // Seating: spots picked from the map (current spots only), one per hut or table on the booking.
      const currentSpotIds = (booking.booking_spots || []).map(row => row.spot_id as string);
      let spotIds = currentSpotIds;
      if (edit.spot_ids !== undefined) {
        if (!Array.isArray(edit.spot_ids) || edit.spot_ids.some((spotId: unknown) => typeof spotId !== 'string')) return fail('The seating is not valid.');
        spotIds = [...new Set(edit.spot_ids as string[])];
        if (spotIds.length !== edit.spot_ids.length) return fail('The same hut or table was chosen twice.');
      }
      const seatsChanged = spotIds.length !== currentSpotIds.length || spotIds.some(spotId => !currentSpotIds.includes(spotId));
      let chosenSpots: Array<{ id: string; type: string; number: string }> = [];
      if (spotIds.length) {
        const { data: spotRows, error: spotError } = await supabase.from('venue_spots').select('id,type,number,active').in('id', spotIds);
        if (spotError) throw spotError;
        chosenSpots = (spotRows || []) as typeof chosenSpots;
        if (chosenSpots.length !== spotIds.length) return fail('One of the huts or tables does not exist.');
        if (seatsChanged && (spotRows || []).some(spot => !spot.active)) return fail('Choose huts and tables from the current map.');
      }
      // When the items or seats change, the seats must match the huts and tables on the booking.
      if ((itemsChanged || seatsChanged) && lines) {
        const need = seatsNeeded(lines);
        const huts = chosenSpots.filter(spot => spot.type === 'hut').length;
        const tables = chosenSpots.filter(spot => spot.type === 'table').length;
        if (huts !== need.huts || tables !== need.tables) {
          const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
          return fail(`The items need ${plural(need.huts, 'hut')} and ${plural(need.tables, 'table')}${lines.some(line => line.item?.id.startsWith('party-children-')) ? ' (a party includes one hut)' : ''}, but ${plural(huts, 'hut')} and ${plural(tables, 'table')} ${huts + tables === 1 ? 'is' : 'are'} chosen.`);
        }
      }

      if (edit.total_amount !== undefined && edit.total_amount !== null && edit.total_amount !== '') {
        const total = Number(edit.total_amount);
        if (!Number.isFinite(total) || total < 0 || total > 10000000) return fail('The total is not valid.');
        updates.total_amount = Math.round(total * 100) / 100;
      } else if (lines && itemsChanged) updates.total_amount = Math.round(lines.reduce((sum, line) => sum + line.price * line.quantity, 0) * 100) / 100;
      if (edit.people_count !== undefined && edit.people_count !== null && edit.people_count !== '') {
        const people = Number(edit.people_count);
        if (!Number.isInteger(people) || people < 1 || people > 5000) return fail('People must be a whole number of at least 1.');
        updates.people_count = people;
      } else if (lines && itemsChanged) updates.people_count = lines.reduce((sum, line) => sum + (line.isPerson ? line.quantity : 0), 0);
      for (const key of ['total_amount', 'people_count'] as const) if (updates[key] !== undefined && Number(updates[key]) === Number(booking[key])) delete updates[key];
      // A booking that is not paid yet is charged its amount due (PayFast, EFT, "Mark paid"), so
      // that follows the new total. Once paid it stays what was paid online; any difference is
      // settled by recording a payment.
      if (!paid && !imported && updates.total_amount !== undefined) {
        updates.amount_due = Math.max(0, Math.round((Number(updates.total_amount) - Number(booking.voucher_amount_used || 0)) * 100) / 100);
      }

      // Notes keep the system marker lines (e.g. IMPORTED_FROM_BOOK, so an imported booking stays recognisable).
      if (edit.notes !== undefined) {
        const notes = editedNotes(booking.notes, text(edit.notes, 500), imported ? IMPORTED_NOTE : undefined);
        if (notes !== (booking.notes || null)) updates.notes = notes;
      }

      // Customer: only when something changed, as a fresh customer row so no other booking sharing the old one is changed.
      let newCustomer: { first_name: string; last_name: string; email: string; phone: string } | null = null;
      if (edit.customer) {
        const next = { first_name: text(edit.customer.first_name, 80), last_name: text(edit.customer.last_name, 80), email: text(edit.customer.email, 254).toLowerCase(), phone: text(edit.customer.phone, 40) };
        if (!next.first_name || !next.last_name) return fail('Enter the customer\'s first name and surname.');
        if (next.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)) return fail(`"${next.email}" is not a valid email address.`);
        const before = customer as { first_name?: string; last_name?: string; email?: string; phone?: string } | null;
        if (next.first_name !== (before?.first_name || '') || next.last_name !== (before?.last_name || '') || next.email !== (before?.email || '') || next.phone !== (before?.phone || '')) newCustomer = next;
      }

      // ── Save ──
      // Seats first: the database swaps them in one step, checks clashes (party huts by time
      // slot) under the seating lock, and refuses a taken spot, leaving the booking untouched.
      // A new party slot changes when the party's hut is in use, so its seats are checked again.
      const seatsMoved = seatsChanged || ((dateChanged || slotChanged) && spotIds.length > 0);
      if (seatsMoved) {
        if (spotIds.length) {
          // The database checks hut clashes using the booking's own slot, so that is saved first
          // and put back if the seats cannot be kept.
          if (slotChanged) {
            const { error: slotError } = await supabase.from('bookings').update({ party_slot: partySlot }).eq('id', booking.id);
            if (slotError) throw slotError;
          }
          const { error: reserveError } = await supabase.rpc('reserve_booking_spots', { p_booking_id: booking.id, p_visit_date: visitDate, p_spot_ids: spotIds });
          if (reserveError) {
            if (slotChanged) await supabase.from('bookings').update({ party_slot: currentSlot }).eq('id', booking.id);
            if (/just taken|invalid|more than once/i.test(reserveError.message)) return fail(`${reserveError.message.replace('Please choose another spot.', '')}Choose another hut or table${slotChanged ? ` for the ${partySlot} slot` : dateChanged ? ` for ${visitDate}` : ''}.`, 409);
            throw reserveError;
          }
        } else {
          const { error: clearSpotsError } = await supabase.from('booking_spots').delete().eq('booking_id', booking.id);
          if (clearSpotsError) throw clearSpotsError;
        }
      }

      if (lines && itemsChanged) {
        const keepIds = new Set(lines.filter(line => line.id).map(line => line.id as string));
        const removeIds = existingLines.map(line => line.id).filter(lineId => !keepIds.has(lineId));
        if (removeIds.length) {
          const { error: removeError } = await supabase.from('booking_items').delete().in('id', removeIds);
          if (removeError) throw removeError;
        }
        for (const line of lines) {
          const row = { quantity: line.quantity, price_per_unit: line.price, subtotal: Math.round(line.price * line.quantity * 100) / 100, metadata: line.metadata };
          const { error: saveItemError } = line.id
            ? await supabase.from('booking_items').update(row).eq('id', line.id)
            : await supabase.from('booking_items').insert({ booking_id: booking.id, ...row });
          if (saveItemError) throw saveItemError;
        }
      }

      // Party lines carry their slot (metadata.partySlot), as online party bookings store it.
      if (slotChanged) {
        const { data: partyLines, error: partyLinesError } = await supabase.from('booking_items').select('id,metadata').eq('booking_id', booking.id);
        if (partyLinesError) throw partyLinesError;
        for (const line of partyLines || []) {
          if (line.metadata?.party !== true || line.metadata.partySlot === partySlot) continue;
          const { error: partyLineError } = await supabase.from('booking_items').update({ metadata: { ...line.metadata, partySlot } }).eq('id', line.id);
          if (partyLineError) throw partyLineError;
        }
      }

      if (newCustomer) {
        const { data: customerRow, error: customerInsertError } = await supabase.from('customers').insert(newCustomer).select('id').single();
        if (customerInsertError) throw customerInsertError;
        updates.customer_id = customerRow.id;
      }
      if (Object.keys(updates).length) {
        const { error: bookingUpdateError } = await supabase.from('bookings').update(updates).eq('id', booking.id);
        if (bookingUpdateError) throw bookingUpdateError;
      }
      if (updates.customer_id) await supabase.from('tickets').update({ customer_id: updates.customer_id }).eq('booking_id', booking.id);
      if (dateChanged) {
        const { error: ticketDateError } = await supabase.from('tickets').update({ visit_date: visitDate }).eq('booking_id', booking.id);
        if (ticketDateError) throw ticketDateError;
        const { error: mealDateError } = await supabase.from('meal_vouchers').update({ visit_date: visitDate }).eq('booking_id', booking.id);
        if (mealDateError) throw mealDateError;
        // QR codes are only valid up to the date they were signed for: re-sign them for the new date.
        await resignBookingQrCodes(booking.id, visitDate);
      }

      // Gate tickets follow the items. Tickets that were already scanned are never touched.
      // An unpaid booking only has tickets once its booking QR code was issued (staff bookings); otherwise
      // they are issued from its items once it is paid.
      let ticketNote = '';
      if (itemsChanged && (paid || (booking.tickets || []).length > 0)) {
        const hasUsed = (booking.tickets || []).some(ticket => ticket.status === 'USED');
        if (hasUsed) ticketNote = ' Some tickets were already scanned, so the tickets were left as they are.';
        else {
          // Tickets staff invalidated stay invalidated: the same number of the new tickets, of the same pass, are cancelled again.
          const invalidated = (booking.tickets || []).filter(ticket => ticket.status === 'CANCELLED').map(ticket => (ticket as { package_id?: string | null }).package_id ?? null);
          const { error: clearError } = await supabase.from('tickets').delete().eq('booking_id', booking.id);
          if (clearError) throw clearError;
          const finalCustomer = newCustomer || customer;
          const name = [finalCustomer?.first_name, finalCustomer?.last_name].filter(Boolean).join(' ') || 'Customer';
          try {
            await generateTicketsAndSendEmail(booking.id, finalCustomer?.email || '', name, { sendEmail: false });
            if (invalidated.length) {
              const { data: rebuilt, error: rebuiltError } = await supabase.from('tickets').select('id,package_id').eq('booking_id', booking.id).eq('status', 'VALID');
              if (rebuiltError) throw rebuiltError;
              const available = [...(rebuilt || [])];
              const toCancel: string[] = [];
              for (const packageId of invalidated) {
                const index = available.findIndex(ticket => (ticket.package_id ?? null) === packageId);
                if (index >= 0) toCancel.push(available.splice(index, 1)[0].id);
              }
              if (toCancel.length) {
                const { error: cancelError } = await supabase.from('tickets').update({ status: 'CANCELLED' }).in('id', toCancel);
                if (cancelError) throw cancelError;
                ticketNote = ` ${toCancel.length} invalidated ticket${toCancel.length === 1 ? ' stays' : 's stay'} invalidated.`;
              }
            }
          } catch (ticketError) { console.error('Could not rebuild tickets after editing', booking.reference, ticketError); ticketNote = ' The tickets could not be rebuilt. Try saving again.'; }
        }
      }

      const seatNames = (spots: Array<{ type: string; number: string } | null | undefined>) => spots.filter(Boolean).map(spot => spotLabel(spot!.type, spot!.number)).join(', ') || 'none';
      const describeLines = (rows: Array<{ quantity: number; price: number; name: string }>) => rows.map(row => `${row.quantity}× ${row.name} @ R${row.price}`);
      await writeAudit(user.id, imported ? 'EDIT_IMPORTED_BOOKING' : 'EDIT_BOOKING', 'booking', booking.id, {
        reference: booking.reference,
        fields: Object.keys(updates),
        ...(itemsChanged && lines ? { items: { from: describeLines(existingLines.map(line => ({ quantity: line.quantity, price: Number(line.price_per_unit), name: String(line.metadata?.name || 'Item') }))), to: describeLines(lines) } } : {}),
        ...(seatsMoved ? { seating: { from: seatNames((booking.booking_spots || []).map(row => (Array.isArray(row.venue_spots) ? row.venue_spots[0] : row.venue_spots) as { type: string; number: string } | null)), to: seatNames(chosenSpots) } } : {}),
        ...(dateChanged ? { visit_date: { from: booking.visit_date, to: visitDate } } : {}),
        ...(slotChanged ? { party_slot: { from: currentSlot, to: partySlot } } : {}),
        ...(updates.total_amount !== undefined ? { total_amount: { from: booking.total_amount, to: updates.total_amount } } : {}),
        ...(updates.people_count !== undefined ? { people_count: { from: booking.people_count, to: updates.people_count } } : {}),
        ...(updates.amount_due !== undefined ? { amount_due: { from: booking.amount_due, to: updates.amount_due } } : {}),
      });
      const changed = itemsChanged || seatsMoved || Object.keys(updates).length > 0;
      // A booking QR code keeps working after any change. Older per-person ticket codes do not match once the
      // tickets are rebuilt or the date moves, so those customers need the new booking email.
      const resendNote = paid && !imported && !booking.qr_token && (dateChanged || (itemsChanged && !ticketNote))
        ? ' Use "Send booking QR" to email the customer their booking QR code.' : '';
      const owedNote = paid && updates.total_amount !== undefined && Number(updates.total_amount) > Number(booking.total_amount)
        ? ' The total went up: record the extra payment under Balance once it is paid.' : '';
      return NextResponse.json({ success: true, message: changed ? `Booking updated.${ticketNote}${resendNote}${owedNote}` : 'Nothing was changed.' });
    }

    if (action === 'purge') {
      // Permanent deletion: the booking and everything attached to it are removed for good.
      if (role !== 'ADMIN') return NextResponse.json({ success: false, error: 'Only admins can permanently delete bookings.' }, { status: 403 });
      if (reason.length < 3) return NextResponse.json({ success: false, error: 'Enter a reason for permanently deleting this booking.' }, { status: 400 });
      const { data: issuedCredits } = await supabase.from('booking_credits').select('id').eq('original_booking_id', booking.id).limit(1);
      if (issuedCredits?.length) return NextResponse.json({ success: false, error: 'A voucher was issued from this booking, so it cannot be permanently deleted. Use Delete instead, which keeps the records.' }, { status: 409 });

      // Give back any voucher balance this booking was still holding.
      const { data: redemptions } = await supabase.from('credit_redemptions').select('id,credit_id,amount_used,released').eq('booking_id', booking.id);
      for (const redemption of redemptions || []) {
        if (redemption.released) continue;
        const { data: credit } = await supabase.from('booking_credits').select('remaining_balance,status').eq('id', redemption.credit_id).maybeSingle();
        if (credit && credit.status !== 'void') await supabase.from('booking_credits').update({ remaining_balance: Number(credit.remaining_balance) + Number(redemption.amount_used), status: 'active' }).eq('id', redemption.credit_id);
      }

      const { data: proofs } = await supabase.from('payment_proofs').select('file_url').eq('booking_id', booking.id);
      const removals: Array<[string, string]> = [['credit_redemptions', 'booking_id'], ['meal_redemptions', 'booking_id'], ['meal_vouchers', 'booking_id'], ['booking_specials', 'booking_id'], ['tickets', 'booking_id'], ['booking_spots', 'booking_id'], ['booking_items', 'booking_id'], ['payment_proofs', 'booking_id'], ['payments', 'booking_id']];
      for (const [table, column] of removals) {
        const { error: removeError } = await supabase.from(table).delete().eq(column, booking.id);
        if (removeError && !['42P01', 'PGRST205'].includes(removeError.code || '')) throw removeError;
      }
      const { error: bookingDeleteError } = await supabase.from('bookings').delete().eq('id', booking.id);
      if (bookingDeleteError) throw bookingDeleteError;
      const proofPaths = (proofs || []).map(proof => proof.file_url).filter((path): path is string => typeof path === 'string' && !path.startsWith('http'));
      if (proofPaths.length) await supabase.storage.from('payment-proofs').remove(proofPaths).catch(() => undefined);
      await writeAudit(user.id, 'PURGE_BOOKING', 'booking', booking.id, { reference: booking.reference, reason, status: booking.status, total_amount: booking.total_amount });
      return NextResponse.json({ success: true, message: `Booking ${booking.reference} was permanently deleted.` });
    }

    if (action === 'resolve_attention') {
      if (!booking.attention_reason) return NextResponse.json({ success: false, error: 'This booking has no open alert.' }, { status: 400 });
      if (reason.length < 3) return NextResponse.json({ success: false, error: 'Describe what was done, e.g. "Refunded in PayFast".' }, { status: 400 });
      const { error: resolveError } = await supabase.from('bookings').update({ attention_reason: null, attention_at: null }).eq('id', booking.id);
      if (resolveError) throw resolveError;
      await writeAudit(user.id, 'RESOLVE_BOOKING_ALERT', 'booking', booking.id, { reference: booking.reference, alert: booking.attention_reason, resolution: reason });
      return NextResponse.json({ success: true, message: 'Alert marked as resolved' });
    }

    // action === 'delete': a soft delete. The booking is cancelled and hidden,
    // but its payments, proofs and history stay for the records. Admins and managers
    // can do this (it is the only way an unpaid booking staff made is removed); paid
    // bookings are refused by archive_booking.
    if (!['ADMIN', 'MANAGER'].includes(role)) return NextResponse.json({ success: false, error: 'Only admins and managers can delete bookings' }, { status: 403 });
    if (reason.length < 3) return NextResponse.json({ success: false, error: 'Enter a reason for deleting this booking.' }, { status: 400 });
    // An unpaid booking with part-payments recorded on it is not deleted with the money still on it (paid bookings are refused by archive_booking).
    const recordedPayments = ['PAID', 'CONFIRMED'].includes(booking.status) ? [] : (booking.payments || []).filter(payment => payment.status === 'COMPLETE' && isImportedPaymentRow(payment));
    if (recordedPayments.length) {
      const amount = recordedPayments.reduce((sum, payment) => sum + Number(payment.amount), 0);
      return NextResponse.json({ success: false, error: `This booking has R${amount.toFixed(2)} in recorded payments. Remove those payments (or refund the customer) before deleting it.` }, { status: 409 });
    }
    const result = await archiveBooking(booking.id, user.id, reason);
    if (!result.ok) return NextResponse.json({ success: false, error: result.detail || 'The booking could not be deleted' }, { status: 409 });
    await writeAudit(user.id, 'DELETE_BOOKING', 'booking', booking.id, { reference: booking.reference, reason, previous_status: result.previousStatus });
    return NextResponse.json({ success: true, message: 'Booking deleted. Its payment records and history are kept.' });
  } catch (error) {
    if (error instanceof AdminAuthError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    console.error('Admin booking action error', error);
    const message = error instanceof Error && error.message.includes('supabase/migrations/') ? error.message : 'Could not process booking action';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
