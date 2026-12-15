-- A refund gives back everything the customer paid, including the part they
-- paid with a voucher.
--
-- issue_booking_voucher used to count only the money payments, so a booking
-- paid with an R690 voucher plus R230 on PayFast was refunded R230 and the
-- R690 voucher stayed used up. It now adds the voucher amount the booking still
-- holds (its credit_redemptions that were not released). The old voucher is
-- left as it is: the new voucher replaces that value.
--
-- A booking paid only by payments staff recorded by hand is refunded exactly
-- those payments, so a payment removed as a mistake is not refunded.
--
-- Only this function changes; it is otherwise the same as in
-- 20261010_imported_booking_payments.sql.

begin;

create or replace function public.issue_booking_voucher(
  p_booking_id uuid,
  p_created_by uuid default null,
  p_deduction_percentage numeric default 0,
  p_reason text default 'cancellation'
) returns table(credit_id uuid, credit_code text, original_amount numeric, customer_email text, customer_name text,
                visit_date date, booking_reference text, paid_amount numeric, deduction_percentage numeric)
language plpgsql security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_booking public.bookings%rowtype;
  v_voucher_used numeric(12,2);
  v_hand_recorded boolean;
  v_cash numeric(12,2);
  v_paid numeric(12,2);
  v_amount numeric(12,2);
  v_pct numeric(5,2) := round(coalesce(p_deduction_percentage, 0), 2);
  v_credit_id uuid;
  v_code text;
  v_customer public.customers%rowtype;
begin
  if v_pct < 0 or v_pct >= 100 then raise exception 'The cancellation fee must be between 0%% and 99%%'; end if;
  if coalesce(p_reason, '') not in ('cancellation', 'closure') then raise exception 'Unknown refund reason'; end if;
  select * into v_booking from public.bookings b where b.id = p_booking_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if v_booking.status not in ('PAID', 'CONFIRMED') then raise exception 'Only paid or confirmed bookings can be refunded'; end if;
  if coalesce(v_booking.voucher_issued, false) then raise exception 'Booking has already been refunded'; end if;
  -- The voucher value this booking used and still holds.
  select coalesce(sum(cr.amount_used), 0)::numeric(12,2) into v_voucher_used
    from public.credit_redemptions cr where cr.booking_id = v_booking.id and not coalesce(cr.released, false);
  -- Payment lines that were all recorded by staff (e.g. a deposit and then the
  -- rest) are the whole of what was paid, even after one was removed.
  select count(*) > 0 and bool_and(coalesce(p.provider_reference, '') like 'IMPORTED%') into v_hand_recorded
    from public.payments p where p.booking_id = v_booking.id;
  -- Money paid: the completed payments. A booking with none recorded was paid
  -- online for the part the voucher did not cover; one copied in from the
  -- booking book, or paid only by payments staff recorded, paid nothing more.
  select coalesce(sum(p.amount), case when v_booking.payment_method = 'IMPORTED' or v_hand_recorded then 0
                                      else greatest(v_booking.total_amount - v_voucher_used, 0) end)::numeric(12,2) into v_cash
    from public.payments p where p.booking_id = v_booking.id and p.status = 'COMPLETE';
  v_paid := v_cash + v_voucher_used;
  if v_paid <= 0 then raise exception 'Booking has no paid amount to refund'; end if;
  v_amount := round(v_paid * (100 - v_pct) / 100, 2);
  if v_amount <= 0 then raise exception 'The cancellation fee leaves nothing to refund'; end if;
  v_code := public.generate_voucher_code();
  insert into public.booking_credits(credit_code, original_booking_id, original_amount, remaining_balance, created_by,
                                     paid_amount, deduction_percentage, issue_reason)
    values (v_code, v_booking.id, v_amount, v_amount, p_created_by, v_paid, v_pct, p_reason)
    returning id into v_credit_id;
  update public.bookings b
     set status = 'CANCELLED', voucher_issued = true, refunded_at = now(), voucher_credit_id = v_credit_id, amount_due = 0,
         attention_reason = null, attention_at = null
   where b.id = v_booking.id;
  update public.payments p set status = 'REFUNDED' where p.booking_id = v_booking.id and p.status = 'COMPLETE';
  select * into v_customer from public.customers c where c.id = v_booking.customer_id;
  return query select v_credit_id, v_code, v_amount, v_customer.email, concat_ws(' ', v_customer.first_name, v_customer.last_name),
                      v_booking.visit_date, v_booking.reference, v_paid, v_pct;
end;
$$;

revoke all on function public.issue_booking_voucher(uuid, uuid, numeric, text) from public, anon, authenticated;
grant execute on function public.issue_booking_voucher(uuid, uuid, numeric, text) to service_role;

commit;
