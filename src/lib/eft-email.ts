import 'server-only';
import { supabase } from '@/lib/supabase';
import { escapeHtml, renderEmailLayout, calloutBox, statusBadge, buttonHtml } from '@/lib/email-layout';
import { BANK_DETAILS } from '@/lib/business-details';
import { getBusinessSettings } from '@/lib/business-settings';
import QRCode from 'qrcode';
import { customerHoldMessage, eftHoldHours, formatJohannesburgDateTime, holdBookingForPayment, isOpenEndedHold, isStaffUnpaidBooking } from '@/lib/booking-holds';
import { bookingScanUrl, ensureBookingQrToken } from '@/lib/booking-qr';
import { sendEmail } from '@/lib/mailer';

/**
 * A large warning for the top of an email: the date and time the customer must
 * pay by, and that the booking is deleted if they have not.
 */
function payByWarning(holdUntil: string, action: string) {
  return `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fef2f2;border:3px solid #dc2626;border-radius:12px;margin:0 0 22px;">
        <tr><td style="padding:20px 22px;text-align:center;">
          <p style="margin:0 0 6px;font-size:13px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;color:#b91c1c;">&#9888; ${escapeHtml(action)} by</p>
          <p style="margin:0 0 12px;font-size:24px;line-height:1.3;font-weight:800;color:#7f1d1d;">${escapeHtml(formatJohannesburgDateTime(holdUntil))}</p>
          <p style="margin:0;font-size:15px;line-height:1.5;color:#7f1d1d;">If we have not received your proof of payment by then, <strong>your booking will be cancelled and deleted</strong>, and your places, hut or table released to other customers.</p>
        </td></tr>
      </table>`;
}

/** A customer-safe reason the instructions were not sent (the booking is not payable). */
export class EftEmailRefused extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

/**
 * Hold the booking for EFT payment and email the bank details. Used when the
 * customer picks EFT, and when staff retry a failed email. The hold never goes
 * beyond EFT_HOLD_HOURS after the booking was made, and a lapsed booking is
 * only revived if the date, seating and voucher are still available.
 */
export async function sendEftInstructions(bookingId: string) {
  const { data: booking, error } = await supabase
    .from('bookings')
    .select('id, reference, status, total_amount, amount_due, visit_date, sold_by, payment_method, people_count, customers(first_name, email)')
    .eq('id', bookingId)
    .maybeSingle();
  if (error) throw error;
  if (!booking || !['UNPAID', 'PAYMENT_PENDING', 'PAYMENT_FAILED'].includes(booking.status)) {
    throw new EftEmailRefused('We could not send the payment instructions. Please check your booking reference and try again.');
  }
  const customer = Array.isArray(booking.customers) ? booking.customers[0] : booking.customers;
  const customerEmail = customer?.email || '';
  if (!customerEmail) throw new EftEmailRefused('We could not send the payment instructions. Please contact support.');
  const payableAmount = Number(booking.amount_due ?? booking.total_amount);
  if (!Number.isFinite(payableAmount) || payableAmount <= 0) throw new EftEmailRefused('This booking has no amount due');

  const hold = await holdBookingForPayment(booking.id, eftHoldHours() * 60);
  if (!hold.ok) throw new EftEmailRefused(customerHoldMessage(hold.reason, 'We could not send the payment instructions. Please contact support.'), 409);
  const holdNotice = booking.status !== 'PAYMENT_PENDING' && isOpenEndedHold(hold.holdUntil)
    ? 'Your booking is reserved for you. Please make the payment and upload your proof of payment before your visit.'
    : booking.status !== 'PAYMENT_PENDING' && hold.holdUntil
    ? `Your booking is held until <strong>${escapeHtml(formatJohannesburgDateTime(hold.holdUntil))}</strong> while we wait for proof of payment. If we have not received it by then, the booking will be cancelled and deleted.`
    : 'We have already received a proof of payment for this booking.';

  // A booking with a payment deadline gets a large warning at the very top of the email.
  const deadline = booking.status !== 'PAYMENT_PENDING' && hold.holdUntil && !isOpenEndedHold(hold.holdUntil) ? hold.holdUntil : null;

  const ref = booking.reference;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  if (process.env.NODE_ENV === 'production' && !appUrl.startsWith('https://')) throw new Error('NEXT_PUBLIC_APP_URL must use HTTPS in production');
  const uploadUrl = `${appUrl}/upload-proof?ref=${encodeURIComponent(ref)}`;
  // A booking staff added gets its booking QR code straight away, so the group can be checked in at the gate
  // even before it is paid. Online bookings get theirs once paid.
  // A problem making the QR code never stops the payment instructions going out.
  let bookingQr: { contentId: string; png: Buffer } | null = null;
  if (isStaffUnpaidBooking(booking)) {
    try {
      bookingQr = { contentId: 'booking-qr', png: await QRCode.toBuffer(bookingScanUrl(appUrl, await ensureBookingQrToken(booking.id)), { type: 'png', width: 320, margin: 1 }) };
    } catch (qrError) {
      console.error(`Could not add the booking QR code to the EFT email for ${ref}`, qrError);
    }
  }
  const qrSection = bookingQr ? `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:2px solid #0EA5E9;border-radius:12px;margin:0 0 18px;">
        <tr><td style="padding:20px;text-align:center;">
          <p style="margin:0 0 12px;font-size:15px;font-weight:700;color:#0f172a;">Your booking QR code: show it at the entrance for your whole group${Number(booking.people_count) > 0 ? ` (${Number(booking.people_count)} ${Number(booking.people_count) === 1 ? 'person' : 'people'})` : ''}.</p>
          <img src="cid:${bookingQr.contentId}" alt="Booking QR code" width="220" height="220" style="display:block;margin:0 auto;border:1px solid #e2e8f0;border-radius:8px;" />
          <p style="margin:12px 0 0;font-size:12px;color:#b91c1c;">This booking is not paid yet. Please pay before your visit.</p>
        </td></tr>
      </table>` : '';
  const { supportEmail, supportPhone } = await getBusinessSettings();
  const bankRow = (label: string, value: string) => `<tr><td style="color:#64748b;">${label}</td><td style="text-align:right;font-weight:600;">${escapeHtml(value)}</td></tr>`;
  const html = renderEmailLayout({
    supportEmail,
    supportPhone,
    preheader: deadline
      ? `Pay R ${payableAmount.toFixed(2)} by ${formatJohannesburgDateTime(deadline)} or booking ${ref} will be cancelled`
      : `Complete your EFT payment of R ${payableAmount.toFixed(2)} for booking ${ref}`,
    bodyHtml: `
      ${deadline ? payByWarning(deadline, 'Pay and upload your proof of payment') : ''}
      ${statusBadge('PAYMENT PENDING', 'amber')}
      <h1 style="margin:0 0 4px;font-size:20px;color:#0f172a;">Complete your EFT payment</h1>
      <p style="margin:0 0 18px;color:#64748b;font-size:13px;">Booking reference ${escapeHtml(ref)}</p>
      <p>Hi ${escapeHtml(customer?.first_name || 'there')},</p>
      <p>Thank you for booking with us. Please transfer the amount below to secure your booking for your visit on <strong>${escapeHtml(booking.visit_date || 'the date selected during booking')}</strong>.</p>
      ${calloutBox({ label: 'Amount to pay', value: `R ${escapeHtml(payableAmount.toFixed(2))}`, tone: 'amber' })}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:10px;margin:0 0 18px;">
        <tr><td style="padding:16px 20px;">
          <p style="margin:0 0 10px;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#64748b;">Banking Details</p>
          <table role="presentation" width="100%" cellpadding="4" cellspacing="0" style="font-size:14px;color:#0f172a;">
            ${bankRow('Bank', BANK_DETAILS.bank)}
            ${bankRow('Account Name', BANK_DETAILS.accountName)}
            ${bankRow('Account Number', BANK_DETAILS.accountNumber)}
            ${bankRow('Branch Code', BANK_DETAILS.branchCode)}
          </table>
        </td></tr>
      </table>
      <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 16px;margin:0 0 18px;">
        <p style="margin:0;color:#b91c1c;font-size:13px;"><strong>Important:</strong> Use <strong>${escapeHtml(ref)}</strong> as your payment reference so we can match your payment.</p>
      </div>
      <p>Once you have paid, upload your proof of payment so we can confirm your booking:</p>
      ${buttonHtml(uploadUrl, 'Upload Proof of Payment')}
      <p style="font-size:13px;color:#64748b;">${holdNotice}${bookingQr ? '' : ' Tickets are issued once our team has reviewed and approved it.'}</p>
      ${qrSection}
    `,
  });
  await sendEmail({
    to: customerEmail, subject: `Payment Instructions for Booking ${ref}`, html, replyTo: supportEmail,
    ...(bookingQr ? { attachments: [{ filename: `${ref}-qr.png`, content: bookingQr.png, contentType: 'image/png', contentId: bookingQr.contentId }] } : {}),
  });
  return { customerEmail };
}

/**
 * Tell the customer their proof of payment was rejected, why, and how to send a
 * new one before their booking is released. Only sent while the booking is
 * unpaid and still held (the proofs page puts it back to unpaid when it rejects
 * the proof); otherwise staff contact the customer themselves.
 */
export async function sendProofRejectedEmail(proofId: string) {
  const { data: proof, error } = await supabase
    .from('payment_proofs')
    .select('id, status, admin_notes, bookings(id, reference, status, total_amount, amount_due, visit_date, expires_at, deleted_at, customers(first_name, email))')
    .eq('id', proofId)
    .maybeSingle();
  if (error) throw error;
  const booking = proof && (Array.isArray(proof.bookings) ? proof.bookings[0] : proof.bookings);
  if (!proof || proof.status !== 'REJECTED' || !booking) throw new EftEmailRefused('This proof of payment is no longer rejected, so no email was sent.');
  const held = booking.status === 'UNPAID' && !booking.deleted_at && Boolean(booking.expires_at) && new Date(booking.expires_at as string).getTime() > Date.now();
  if (!held) throw new EftEmailRefused('This booking is no longer waiting for a new proof of payment, so no email was sent. Contact the customer directly if needed.');
  const customer = Array.isArray(booking.customers) ? booking.customers[0] : booking.customers;
  const customerEmail = customer?.email || '';
  if (!customerEmail) throw new EftEmailRefused('This booking has no customer email address.');

  const ref = booking.reference;
  const payableAmount = Number(booking.amount_due ?? booking.total_amount);
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  if (process.env.NODE_ENV === 'production' && !appUrl.startsWith('https://')) throw new Error('NEXT_PUBLIC_APP_URL must use HTTPS in production');
  const uploadUrl = `${appUrl}/upload-proof?ref=${encodeURIComponent(ref)}`;
  const openEnded = isOpenEndedHold(booking.expires_at);
  const deadline = openEnded
    ? 'Please upload a new proof of payment before your visit.'
    : `Please upload a new proof of payment by <strong>${escapeHtml(formatJohannesburgDateTime(booking.expires_at as string))}</strong>. If we have not received it by then, the booking will be cancelled and deleted.`;
  const reason = String(proof.admin_notes || '').trim();
  const { supportEmail, supportPhone } = await getBusinessSettings();
  const bankRow = (label: string, value: string) => `<tr><td style="color:#64748b;">${label}</td><td style="text-align:right;font-weight:600;">${escapeHtml(value)}</td></tr>`;
  const html = renderEmailLayout({
    supportEmail,
    supportPhone,
    preheader: `We could not confirm the payment for booking ${ref}`,
    bodyHtml: `
      ${openEnded ? '' : payByWarning(booking.expires_at as string, 'Upload a new proof of payment')}
      ${statusBadge('ACTION NEEDED', 'amber')}
      <h1 style="margin:0 0 4px;font-size:20px;color:#0f172a;">We could not confirm your payment</h1>
      <p style="margin:0 0 18px;color:#64748b;font-size:13px;">Booking reference ${escapeHtml(ref)}</p>
      <p>Hi ${escapeHtml(customer?.first_name || 'there')},</p>
      <p>We checked the proof of payment you sent for your visit on <strong>${escapeHtml(booking.visit_date || 'the date you booked')}</strong>, but we could not match it to a payment for this booking, so your booking is not confirmed yet.</p>
      ${reason ? `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin:0 0 18px;"><p style="margin:0;color:#92400e;font-size:14px;"><strong>Reason:</strong> ${escapeHtml(reason)}</p></div>` : ''}
      ${Number.isFinite(payableAmount) && payableAmount > 0 ? calloutBox({ label: 'Amount to pay', value: `R ${escapeHtml(payableAmount.toFixed(2))}`, tone: 'amber' }) : ''}
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:10px;margin:0 0 18px;">
        <tr><td style="padding:16px 20px;">
          <p style="margin:0 0 10px;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#64748b;">Banking Details</p>
          <table role="presentation" width="100%" cellpadding="4" cellspacing="0" style="font-size:14px;color:#0f172a;">
            ${bankRow('Bank', BANK_DETAILS.bank)}
            ${bankRow('Account Name', BANK_DETAILS.accountName)}
            ${bankRow('Account Number', BANK_DETAILS.accountNumber)}
            ${bankRow('Branch Code', BANK_DETAILS.branchCode)}
          </table>
        </td></tr>
      </table>
      <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 16px;margin:0 0 18px;">
        <p style="margin:0;color:#b91c1c;font-size:13px;"><strong>Important:</strong> Use <strong>${escapeHtml(ref)}</strong> as your payment reference so we can match your payment.</p>
      </div>
      <p>${deadline}</p>
      ${buttonHtml(uploadUrl, 'Upload a New Proof of Payment')}
      <p style="font-size:13px;color:#64748b;">If you believe this is a mistake, please reply to this email or contact us and we will help.</p>
    `,
  });
  await sendEmail({ to: customerEmail, subject: `Action needed: payment for booking ${ref}`, html, replyTo: supportEmail });
  return { customerEmail };
}
