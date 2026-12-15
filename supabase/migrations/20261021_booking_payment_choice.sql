-- 20261021_booking_payment_choice.sql
--
-- Records how an online customer chose to pay (PayFast or manual EFT) when they
-- choose it, so staff can see it on an unpaid booking. The latest choice wins
-- (a customer can cancel PayFast and switch to EFT). Bookings made before this
-- column existed simply show no choice. Nothing else changes. Safe to run more
-- than once.

begin;

alter table public.bookings add column if not exists payment_choice text;

alter table public.bookings drop constraint if exists bookings_payment_choice_check;
alter table public.bookings add constraint bookings_payment_choice_check
  check (payment_choice is null or payment_choice in ('PAYFAST', 'EFT'));

comment on column public.bookings.payment_choice is
  'How an online customer chose to pay before paying: PAYFAST or EFT (latest choice). Null for staff bookings and bookings made before this was recorded.';

commit;

notify pgrst, 'reload schema';
