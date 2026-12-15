-- 20261019_unpaid_bookings_24_hours.sql
--
-- Online bookings now have 24 hours to be paid (was 48). This deletes online
-- bookings that are still unpaid 24 hours after they were made, instead of 48.
-- The rules are otherwise exactly as in 20261016_expire_online_unpaid_bookings.sql:
-- staff bookings, paid bookings, bookings with a payment or a proof under review,
-- flagged bookings, and bookings still inside their payment window (e.g. EFT
-- bookings made before this change, which keep the 48 hours they were promised,
-- or a customer given 24 hours to send a new proof) are never touched.
--
-- Safe to run more than once. The pg_cron job from 20261016 keeps calling it.

begin;

create or replace function public.expire_online_unpaid_bookings()
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_booking record;
  v_result record;
  v_count integer := 0;
begin
  for v_booking in
    select b.id, b.reference, b.status, b.created_at
      from public.bookings b
     where b.deleted_at is null
       and b.status in ('UNPAID', 'PAYMENT_FAILED')
       and b.sold_by is null
       and coalesce(b.payment_method, '') not in ('MANUAL_EFT', 'IMPORTED')
       and coalesce(b.reference, '') not ilike 'IM-%'
       and b.created_at < now() - interval '24 hours'
       and (b.expires_at is null or b.expires_at < now() - interval '30 minutes')
       and b.attention_reason is null
       and not coalesce(b.voucher_issued, false)
       and not exists (select 1 from public.payments p where p.booking_id = b.id and p.status <> 'VOID')
       and not exists (select 1 from public.payment_proofs pp where pp.booking_id = b.id and pp.status = 'PENDING')
     order by b.created_at
     limit 500
     for update of b skip locked
  loop
    select * into v_result
      from public.archive_booking(v_booking.id, null, 'Online booking not paid within 24 hours (deleted automatically)');
    if v_result.ok then
      v_count := v_count + 1;
      insert into public.admin_audit_log(actor_id, actor_email, action, entity_type, entity_id, details)
      values (null, 'system', 'AUTO_DELETE_UNPAID_BOOKING', 'booking', v_booking.id::text,
              jsonb_build_object('reference', v_booking.reference, 'previous_status', v_booking.status, 'created_at', v_booking.created_at));
    end if;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.expire_online_unpaid_bookings() from public, anon, authenticated;
grant execute on function public.expire_online_unpaid_bookings() to service_role;

commit;

-- Check: online unpaid bookings that will be deleted the next time it runs.
select b.reference, b.status, b.created_at, b.expires_at
  from public.bookings b
 where b.deleted_at is null
   and b.status in ('UNPAID', 'PAYMENT_FAILED')
   and b.sold_by is null
   and coalesce(b.payment_method, '') not in ('MANUAL_EFT', 'IMPORTED')
   and coalesce(b.reference, '') not ilike 'IM-%'
   and b.created_at < now() - interval '24 hours'
   and (b.expires_at is null or b.expires_at < now() - interval '30 minutes')
   and b.attention_reason is null
   and not coalesce(b.voucher_issued, false)
   and not exists (select 1 from public.payments p where p.booking_id = b.id and p.status <> 'VOID')
   and not exists (select 1 from public.payment_proofs pp where pp.booking_id = b.id and pp.status = 'PENDING')
 order by b.created_at;
