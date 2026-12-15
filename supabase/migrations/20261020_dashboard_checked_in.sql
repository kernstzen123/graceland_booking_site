-- 20261020_dashboard_checked_in.sql
--
-- Dashboard "Checked in": no longer counts tickets of bookings that were later
-- cancelled, refunded or deleted (they are not in "Guests booked" either).
-- Bookings still on the books, paid or not, count as before.
-- Only that one figure changes; admin_day_overview is otherwise the same as in
-- 20261004_specials_and_meals.sql. Safe to run more than once.

begin;

create or replace function public.admin_day_overview(p_date date)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  with day as (
    select * from public.bookings where visit_date = p_date
  ),
  paid as (
    select * from day where status in ('PAID', 'CONFIRMED')
  ),
  sales as (
    select coalesce(pk.name, h.name, bi.metadata->>'name', 'Other') as name,
           sum(bi.quantity) as units, sum(bi.subtotal) as revenue
    from public.booking_items bi
    join paid p on p.id = bi.booking_id
    left join public.packages pk on pk.id = bi.package_id
    left join public.huts h on h.id = bi.hut_id
    group by 1
  )
  select jsonb_build_object(
    'headcount', (select coalesce(sum(people_count), 0) from paid),
    'revenue', (select coalesce(sum(total_amount), 0) from paid),
    'bookings', (select count(*) from day),
    'breakdown', (select coalesce(jsonb_object_agg(name, jsonb_build_object('units', units, 'revenue', revenue)), '{}'::jsonb) from sales),
    'unscanned', (select count(*) from public.tickets t join paid p on p.id = t.booking_id where t.status = 'VALID'),
    'scanned', (select count(*) from public.tickets t join day d on d.id = t.booking_id
                 where t.status = 'USED' and d.status not in ('CANCELLED', 'REFUNDED') and d.deleted_at is null),
    'lastWeekHeadcount', (select coalesce(sum(people_count), 0) from public.bookings where visit_date = p_date - 7 and status in ('PAID', 'CONFIRMED')),
    'pendingProofs', (select count(*) from public.payment_proofs where status = 'PENDING'),
    'capacity', coalesce((select daily_capacity from public.business_settings limit 1), 500),
    'meals', jsonb_build_object(
      'issued', (select count(*) from public.meal_vouchers m join paid p on p.id = m.booking_id where m.visit_date = p_date and m.status <> 'CANCELLED'),
      'redeemed', (select count(*) from public.meal_vouchers m join paid p on p.id = m.booking_id where m.visit_date = p_date and m.status = 'REDEEMED'),
      'unredeemed', (select count(*) from public.meal_vouchers m join paid p on p.id = m.booking_id where m.visit_date = p_date and m.status = 'VALID')
    )
  );
$$;

revoke all on function public.admin_day_overview(date) from public, anon, authenticated;
grant execute on function public.admin_day_overview(date) to service_role;

commit;
