import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../supabase');
const db = new PGlite({ extensions: { uuid_ossp } });
const failures = [];
const check = (label, condition, extra = '') => {
  if (!condition) failures.push(`${label}${extra ? `  (${extra})` : ''}`);
};
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
const expectError = async (label, sql, pattern) => {
  try { await db.exec(sql); check(label, false, 'no error'); }
  catch (error) { check(label, pattern.test(error.message), error.message); }
};

/**
 * Builds the database from supabase/schema.sql and every migration in an
 * in-memory Postgres (PGlite), with Supabase-like roles, then checks the
 * security lockdown and the booking, payment and voucher functions.
 */
it('database migrations and functions behave correctly', async () => {
  // ── Supabase-like environment ────────────────────────────────────────────
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    create schema auth;
    create table auth.users (id uuid primary key default gen_random_uuid(), email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, owner text, file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now(), updated_at timestamptz default now());
  `);

  await db.exec(fs.readFileSync(path.join(repo, 'schema.sql'), 'utf8'));
  const migrations = fs.readdirSync(path.join(repo, 'migrations')).filter(f => f.endsWith('.sql')).sort();
  const target = '20260927_security_hardening.sql';
  const part2 = '20260928_production_hardening.sql';
  for (const file of migrations.filter(f => f < target)) {
    try { await db.exec(fs.readFileSync(path.join(repo, 'migrations', file), 'utf8')); }
    catch (error) { console.log(`(pre-existing migration ${file} failed in test env: ${error.message})`); }
  }

  // State before hardening: anon can call a privileged function (the reported hole).
  await db.exec(`set role anon`);
  try { await db.query(`select * from public.issue_booking_voucher('00000000-0000-0000-0000-000000000000')`); check('before: anon can execute issue_booking_voucher', false, 'no error'); }
  catch (error) { check('before: anon can execute issue_booking_voucher (reaches function body)', /Booking not found/.test(error.message), error.message); }
  await db.exec(`reset role`);

  // Seed a little data before the migration (to check the migration on existing rows).
  await db.exec(`insert into business_settings(business_name, daily_capacity) values ('Graceland', 10)`);

  const migrationSql = fs.readFileSync(path.join(repo, 'migrations', target), 'utf8');
  await db.exec(migrationSql);
  check('migration applies', true);
  await db.exec(migrationSql);
  check('migration applies a second time (idempotent)', true);
  // Existing data the second migration must carry over.
  await db.exec(`insert into customers(first_name,last_name,email,phone) values ('Old','Row','o@example.com','1')`);
  await db.exec(`insert into bookings(reference, customer_id, visit_date, status, total_amount, people_count, notes) select 'BK-OLD', id, '2026-01-01', 'PAID', 100, 1, 'TICKETS_EMAIL_SENT' from customers where email = 'o@example.com'`);
  const part2Sql = fs.readFileSync(path.join(repo, 'migrations', part2), 'utf8');
  await db.exec(part2Sql);
  check('second migration applies', true);
  await db.exec(part2Sql);
  check('second migration applies a second time (idempotent)', true);
  // Later migrations (e.g. the new seating map), in order, each applied twice.
  for (const file of migrations.filter(f => f > part2)) {
    const sql = fs.readFileSync(path.join(repo, 'migrations', file), 'utf8');
    try { await db.exec(sql); await db.exec(sql); } catch (error) { check(`${file} applies twice`, false, error.message); }
  }
  check('old TICKETS_EMAIL_SENT note carried into tickets_emailed_at', Boolean((await one(`select tickets_emailed_at from bookings where reference = 'BK-OLD'`)).tickets_emailed_at));
  const settings = await rows(`select daily_capacity, support_email, support_phone from business_settings`);
  check('exactly one business settings row, with support contact', settings.length === 1 && settings[0].support_email === 'support@gracelandvenuespaarl.co.za', JSON.stringify(settings));
  await expectError('a second business settings row is refused', `insert into business_settings(business_name) values ('dup')`, /duplicate key/);

  // ── Privileges ───────────────────────────────────────────────────────────
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`);
    for (const [label, sql] of [
      ['issue_booking_voucher', `select * from public.issue_booking_voucher('00000000-0000-0000-0000-000000000000')`],
      ['reserve_capacity', `select public.reserve_capacity('2030-01-01', 1, '{}'::jsonb, 'X', 1)`],
      ['set_booking_payment_status', `select * from public.set_booking_payment_status('00000000-0000-0000-0000-000000000000', 'PAID')`],
      ['hold_booking_for_payment', `select * from public.hold_booking_for_payment('00000000-0000-0000-0000-000000000000', 15, 48)`],
      ['release_expired_booking_vouchers', `select public.release_expired_booking_vouchers()`],
      ['recheck_capacity_for_approval', `select public.recheck_capacity_for_approval('00000000-0000-0000-0000-000000000000')`],
      ['create_booking', `select * from public.create_booking('2030-01-01', 1, '{}'::jsonb, 'X', 1, null, null, null, '[]'::jsonb)`],
      ['claim_ticket_email', `select public.claim_ticket_email('00000000-0000-0000-0000-000000000000')`],
      ['generate_voucher_code', `select public.generate_voucher_code()`],
      ['select bookings', `select count(*) from public.bookings`],
      ['select customers', `select count(*) from public.customers`],
      ['update booking_credits', `update public.booking_credits set remaining_balance = 9999`],
    ]) {
      try { await db.query(sql); check(`${role} blocked: ${label}`, false, 'no error'); }
      catch (error) { check(`${role} blocked: ${label}`, /permission denied/.test(error.message), error.message); }
    }
    await db.exec(`reset role`);
  }
  await db.exec(`set role authenticated`);
  try { await db.query(`select public.current_staff_role()`); check('authenticated can still run current_staff_role (used by RLS policies)', true); }
  catch (error) { check('authenticated can still run current_staff_role', false, error.message); }
  await db.exec(`reset role`);
  const unpinned = await rows(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')`);
  check('every SECURITY DEFINER function has a fixed search_path', unpinned.length === 0, unpinned.map(r => r.proname).join(', '));
  const noRls = await rows(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
  check('row level security enabled on every table', noRls.length === 0, noRls.map(r => r.relname).join(', '));
  const bucket = await one(`select file_size_limit, allowed_mime_types from storage.buckets where id = 'payment-proofs'`);
  check('proof bucket limited to 10 MB PDF/JPG/PNG', bucket && Number(bucket.file_size_limit) === 10485760 && bucket.allowed_mime_types.length === 3);
  const fks = await rows(`select conrelid::regclass::text as t, confdeltype from pg_constraint where contype = 'f' and confrelid = 'public.bookings'::regclass and conrelid in ('public.payments'::regclass, 'public.payment_proofs'::regclass)`);
  check('payments/proofs no longer cascade-delete with a booking', fks.length === 2 && fks.every(r => r.confdeltype === 'r'), JSON.stringify(fks));

  // From here on act as the server does (service role).
  await db.exec(`set role service_role`);
  const customer = `'{"firstName":"Test","lastName":"User","email":"t@example.com","phone":"0820000000"}'::jsonb`;
  const future = (await one(`select ((now() at time zone 'Africa/Johannesburg')::date + 10) as d`)).d.toISOString().slice(0, 10);
  const reserve = async (ref, people, total, voucher = null) => (await one(`select public.reserve_capacity($1::date, $2, ${customer}, $3, $4, null, null, $5) as id`, [future, people, ref, total, voucher])).id;
  const spots = await rows(`select id, number from public.venue_spots where active order by type, number limit 3`);
  const status = async id => one(`select status, expires_at, notes, attention_reason, deleted_at, amount_due from public.bookings where id = $1`, [id]);
  const lapse = id => db.query(`update public.bookings set expires_at = now() - interval '1 minute' where id = $1`, [id]);

  // ── Lapsed hold: capacity ────────────────────────────────────────────────
  const a = await reserve('BK-A', 6, 600);
  await db.query(`select public.reserve_booking_spots($1, $2::date, $3::uuid[])`, [a, future, [spots[0].id]]);
  await lapse(a);
  const b = await reserve('BK-B', 6, 600); // fits only because A lapsed
  check('lapsed booking frees its places for others', Boolean(b));
  let r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'PAYFAST')`, [a]);
  check('late payment on a full day is refused (FULL)', r.ok === false && r.reason === 'FULL', r.detail);
  check('refused late payment leaves booking unchanged', (await status(a)).status === 'UNPAID');
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'ADMIN_OVERRIDE', true, 600, 'ADMIN-a')`, [a]);
  check('admin force marks it paid anyway', r.ok === true && r.reclaimed === true && (await status(a)).status === 'PAID');
  check('forced mark-paid recorded the payment', Number((await one(`select count(*) as n from public.payments where booking_id = $1 and status = 'COMPLETE'`, [a])).n) === 1);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID')`, [a]);
  check('second confirmation reports ALREADY_PAID', r.ok === false && r.reason === 'ALREADY_PAID');

  // ── Lapsed hold: seating ─────────────────────────────────────────────────
  await db.exec(`update public.business_settings set daily_capacity = 500`);
  const c = await reserve('BK-C', 2, 200);
  await db.query(`select public.reserve_booking_spots($1, $2::date, $3::uuid[])`, [c, future, [spots[1].id]]);
  await lapse(c);
  const d = await reserve('BK-D', 2, 200);
  await db.query(`select public.reserve_booking_spots($1, $2::date, $3::uuid[])`, [d, future, [spots[1].id]]);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAYMENT_PENDING')`, [c]);
  check('late proof when the hut was re-booked is refused (SEAT_TAKEN)', r.ok === false && r.reason === 'SEAT_TAKEN', r.detail);

  // ── Lapsed hold that is still available is revived ──────────────────────
  const e = await reserve('BK-E', 2, 200);
  await lapse(e);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAYMENT_PENDING')`, [e]);
  check('late proof with room left moves to PAYMENT_PENDING', r.ok === true && r.reclaimed === true && (await status(e)).status === 'PAYMENT_PENDING');
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'MANUAL_EFT', false, 200, 'EFT-1')`, [e]);
  check('approving the proof marks it paid', r.ok === true && r.reclaimed === false && (await status(e)).status === 'PAID');

  // ── Voucher release and re-apply ─────────────────────────────────────────
  await db.query(`insert into public.booking_credits(credit_code, original_booking_id, original_amount, remaining_balance) values ('GRC-TEST0001', $1, 500, 500)`, [a]);
  const credit = async () => one(`select remaining_balance, status from public.booking_credits where credit_code = 'GRC-TEST0001'`);
  const redemption = async id => one(`select amount_used, released from public.credit_redemptions where booking_id = $1`, [id]);
  const v = await reserve('BK-V', 2, 800, 'GRC-TEST0001'); // voucher covers 500, 300 due
  check('voucher applied on booking', Number((await credit()).remaining_balance) === 0 && (await credit()).status === 'depleted' && Number((await status(v)).amount_due) === 300);
  await lapse(v);
  const released = (await one(`select public.release_expired_booking_vouchers() as n`)).n;
  check('release job returns the voucher balance of a lapsed booking', released === 1 && Number((await credit()).remaining_balance) === 500 && (await credit()).status === 'active' && (await redemption(v)).released === true, `released=${released}`);
  check('release job is idempotent', (await one(`select public.release_expired_booking_vouchers() as n`)).n === 0);
  r = await one(`select * from public.hold_booking_for_payment($1, 15, 48)`, [v]);
  check('PayFast retry re-applies the voucher and holds again', r.ok === true && Number((await credit()).remaining_balance) === 0 && (await redemption(v)).released === false && (await status(v)).status === 'UNPAID' && new Date((await status(v)).expires_at) > new Date());
  await lapse(v);
  await one(`select public.release_expired_booking_vouchers() as n`);
  const w = await reserve('BK-W', 2, 700, 'GRC-TEST0001'); // spends the released 500
  check('released balance can be used on a new booking', Number((await credit()).remaining_balance) === 0 && Number((await redemption(w)).amount_used) === 500);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'PAYFAST')`, [v]);
  check('late payment refused when the voucher was spent elsewhere (VOUCHER_UNAVAILABLE)', r.ok === false && r.reason === 'VOUCHER_UNAVAILABLE' && Number((await credit()).remaining_balance) === 0 && (await status(v)).status === 'UNPAID', r.detail);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'PAYFAST', true)`, [v]);
  check('force does not bypass a voucher shortfall', r.ok === false && r.reason === 'VOUCHER_UNAVAILABLE');
  // reserve_capacity releases lapsed holds on the voucher before applying it
  await lapse(w);
  const x = await reserve('BK-X', 2, 600, 'GRC-TEST0001');
  check('reserve_capacity releases a lapsed hold on the same voucher first', Boolean(x) && (await redemption(w)).released === true && Number((await redemption(x)).amount_used) === 500 && Number((await credit()).remaining_balance) === 0, `balance ${(await credit()).remaining_balance}`);
  // Vouchers can only be used in the season they were issued in
  await db.query(`insert into public.booking_credits(credit_code, original_booking_id, original_amount, remaining_balance, created_at) values ('GRC-OLDSEASON', $1, 300, 300, now() - interval '2 years')`, [a]);
  await expectError('a voucher from an earlier season is refused', `select public.reserve_capacity('${future}'::date, 1, ${customer}, 'BK-OLDV', 200, null, null, 'GRC-OLDSEASON')`, /voucher has expired/);
  check('an expired voucher keeps its balance', Number((await one(`select remaining_balance from public.booking_credits where credit_code = 'GRC-OLDSEASON'`)).remaining_balance) === 300);
  check('voucher expiry is the 30 April that ends its season', (await one(`select public.voucher_expiry_date('2026-10-03 10:00+02'::timestamptz)::text as d, public.voucher_expiry_date('2027-06-10 10:00+02'::timestamptz)::text as e`)).d === '2027-04-30' && (await one(`select public.voucher_expiry_date('2027-06-10 10:00+02'::timestamptz)::text as e`)).e === '2028-04-30');

  // ── Hold extension rules ─────────────────────────────────────────────────
  const h = await reserve('BK-H', 2, 200);
  const before = new Date((await status(h)).expires_at);
  r = await one(`select * from public.hold_booking_for_payment($1, 2880, 48)`, [h]);
  const after = new Date(r.hold_until);
  check('EFT hold extends to about 48h after the booking was made', r.ok && after - before > 47 * 3600e3);
  r = await one(`select * from public.hold_booking_for_payment($1, 15, 48)`, [h]);
  check('a later PayFast start never shortens the EFT hold', r.ok && new Date(r.hold_until).getTime() === after.getTime());
  await db.query(`update public.bookings set created_at = now() - interval '49 hours', expires_at = now() - interval '1 hour' where id = $1`, [h]);
  r = await one(`select * from public.hold_booking_for_payment($1, 2880, 48)`, [h]);
  check('no hold beyond 48h after the booking was made (EXPIRED)', r.ok === false && r.reason === 'EXPIRED');
  const f = await reserve('BK-F', 2, 200);
  await db.query(`update public.bookings set status = 'PAYMENT_FAILED', notes = 'first line' || chr(10) || 'PAYFAST_FAILED' where id = $1`, [f]);
  r = await one(`select * from public.hold_booking_for_payment($1, 15, 48)`, [f]);
  const fs1 = await status(f);
  check('retry after a failed PayFast payment revives it to UNPAID and clears the failure note', r.ok && fs1.status === 'UNPAID' && fs1.notes === 'first line', JSON.stringify(fs1.notes));
  r = await one(`select * from public.hold_booking_for_payment($1, 15, 48)`, [a]);
  check('paid booking cannot be put back on hold', r.ok === false && r.reason === 'ALREADY_PAID');

  // ── Refund with fee ──────────────────────────────────────────────────────
  await db.query(`insert into public.payments(booking_id, amount, method, status, provider_reference) values ($1, 450, 'PAYFAST', 'COMPLETE', 'pf-e')`, [e]);
  await db.query(`delete from public.payments where booking_id = $1 and provider_reference = 'EFT-1'`, [e]).catch(() => {});
  const refund = await one(`select * from public.issue_booking_voucher($1, null, 15, 'cancellation')`, [e]);
  check('refund voucher = paid less 15% fee, in one step', Number(refund.original_amount) === 382.5 && Number(refund.paid_amount) === 450 && Number(refund.deduction_percentage) === 15, JSON.stringify({ amount: refund.original_amount, paid: refund.paid_amount }));
  const stored = await one(`select original_amount, remaining_balance, paid_amount, deduction_percentage, issue_reason from public.booking_credits where id = $1`, [refund.credit_id]);
  check('stored voucher matches (no full-value voucher ever existed)', Number(stored.original_amount) === 382.5 && Number(stored.remaining_balance) === 382.5 && stored.issue_reason === 'cancellation');
  check('refunded booking cancelled, payment marked refunded', (await status(e)).status === 'CANCELLED' && Number((await one(`select count(*) as n from public.payments where booking_id = $1 and status = 'COMPLETE'`, [e])).n) === 0);
  await expectError('100% fee rejected', `select * from public.issue_booking_voucher('${a}', null, 100)`, /between 0% and 99%/);
  const legacy = await one(`select * from public.issue_booking_voucher($1, null)`, [a]); // old two-argument call still works
  check('two-argument call (currently deployed code) still works', Number(legacy.original_amount) === 600);

  // ── Soft delete ──────────────────────────────────────────────────────────
  r = await one(`select * from public.archive_booking($1, null, 'test')`, [b]);
  check('unpaid booking can be deleted', r.ok === true && (await status(b)).status === 'CANCELLED' && (await status(b)).deleted_at);
  r = await one(`select * from public.archive_booking($1, null, 'duplicate')`, [x]); // X holds the whole 500
  check('deleting an unpaid voucher booking returns the voucher amount', r.ok && Number((await credit()).remaining_balance) === 500 && (await credit()).status === 'active' && (await redemption(x)).released === true);
  const p = await reserve('BK-P', 2, 100);
  await one(`select * from public.set_booking_payment_status($1, 'PAID', 'ADMIN_OVERRIDE', false, 100, 'ADMIN-p')`, [p]);
  r = await one(`select * from public.archive_booking($1, null, 'test')`, [p]);
  check('paid booking cannot be deleted', r.ok === false && r.reason === 'PAID');
  await expectError('reason required to delete', `select * from public.archive_booking('${d}', null, '  ')`, /reason is required/);
  await expectError('hard delete of a booking with payments is blocked', `delete from public.bookings where id = '${p}'`, /violates foreign key/);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID')`, [b]);
  check('deleted booking cannot be marked paid', r.ok === false && r.reason === 'CANCELLED');

  // ── Bookings list filters ────────────────────────────────────────────────
  await db.query(`update public.bookings set attention_reason = 'test alert', attention_at = now() where id = $1`, [c]);
  const all = await rows(`select reference from public.admin_search_bookings(null, null, null, 200, 0)`);
  const deleted = await rows(`select reference from public.admin_search_bookings(null, 'DELETED', null, 200, 0)`);
  const attention = await rows(`select reference, attention_reason from public.admin_search_bookings(null, 'ATTENTION', null, 200, 0)`);
  check('deleted bookings hidden from the default list', !all.some(row => row.reference === 'BK-B'));
  check('"Deleted" filter shows them', deleted.some(row => row.reference === 'BK-B') && deleted.every(row => ['BK-B', 'BK-X'].includes(row.reference)));
  check('"Needs attention" filter', attention.length === 1 && attention[0].reference === 'BK-C');

  // ── Existing dashboard/report functions still work for the server ───────
  const overview = await one(`select public.admin_day_overview($1::date) as o`, [future]);
  check('admin_day_overview still works for the server', overview.o && typeof overview.o.headcount !== 'undefined');
  const report = await one(`select public.admin_report_data($1::date, $1::date, 'visit') as r`, [future]);
  check('admin_report_data still works and excludes released voucher amounts', report.r && Array.isArray(report.r.bookings));
  const lock = await one(`select public.check_api_rate_limit('k', 2, 60) as ok`);
  check('rate limiter still works for the server', lock.ok === true);

  // ── Proof under review keeps its hold ────────────────────────────────────
  const q = await reserve('BK-Q', 2, 100);
  await one(`select * from public.set_booking_payment_status($1, 'PAYMENT_PENDING')`, [q]);
  await lapse(q); // expires_at in the past, but PAYMENT_PENDING always holds
  r = await one(`select * from public.hold_booking_for_payment($1, 2880, 48)`, [q]);
  check('EFT email for a booking under review is allowed and changes nothing', r.ok === true && (await status(q)).status === 'PAYMENT_PENDING');
  r = await one(`select * from public.set_booking_payment_status($1, 'PAYMENT_PENDING')`, [q]);
  check('second proof upload keeps PAYMENT_PENDING', r.ok === true && r.reclaimed === false);
  r = await one(`select * from public.archive_booking($1, null, 'x')`, [q]);
  check('booking with a proof under review cannot be deleted', r.ok === false && r.reason === 'PROOF_PENDING');
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'MANUAL_EFT', false, 100, 'EFT-q')`, [q]);
  check('approving a proof under review does not re-check (places were held)', r.ok === true && r.reclaimed === false);

  // ── Voucher code format ─────────────────────────────────────────────────
  const codes = await rows(`select public.generate_voucher_code() as c from generate_series(1, 200)`);
  check('new voucher codes are GRC-XXXX-XXXX-XXXX from the unambiguous alphabet', codes.every(r => /^GRC-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(r.c)), codes[0].c);
  check('200 generated codes are all different', new Set(codes.map(r => r.c)).size === 200);
  check('refund vouchers use the new format', /^GRC-\w{4}-\w{4}-\w{4}$/.test(legacy.credit_code) || /^GRC-\w{4}-\w{4}-\w{4}$/.test((await one(`select * from public.issue_booking_voucher($1, null)`, [p])).credit_code));

  // ── create_booking: all or nothing ──────────────────────────────────────
  const items = JSON.stringify([{ quantity: 2, price_per_unit: 100, subtotal: 200, metadata: { name: 'Adult', isPerson: true } }]);
  await db.query(`insert into public.booking_credits(credit_code, original_booking_id, original_amount, remaining_balance) values ('GRC-ATOM-ATOM-ATOM', $1, 150, 150)`, [a]);
  const takenSpot = spots[2].id;
  const holder = await reserve('BK-HOLDER', 2, 200);
  await db.query(`select public.reserve_booking_spots($1, $2::date, $3::uuid[])`, [holder, future, [takenSpot]]);
  const bookingsBefore = Number((await one(`select count(*) as n from public.bookings`)).n);
  await expectError('create_booking fails when the seat is taken', `select * from public.create_booking('${future}', 2, ${customer}, 'BK-ATOM1', 200, null, 'idem-atom', 'GRC-ATOM-ATOM-ATOM', '${items}'::jsonb, array['${takenSpot}']::uuid[])`, /seating spot was just taken/);
  check('...and leaves no booking behind', Number((await one(`select count(*) as n from public.bookings`)).n) === bookingsBefore);
  check('...and does not use the voucher', Number((await one(`select remaining_balance from public.booking_credits where credit_code = 'GRC-ATOM-ATOM-ATOM'`)).remaining_balance) === 150);
  const created = await one(`select * from public.create_booking($1::date, 2, ${customer}, 'BK-ATOM2', 200, null, 'idem-atom2', 'GRC-ATOM-ATOM-ATOM', $2::jsonb, array[]::uuid[], '2026-09-09', '2026-09-28')`, [future, items]);
  const createdRow = await one(`select status, amount_due, terms_version, privacy_version, terms_accepted_at, (select count(*) from public.booking_items where booking_id = $1) as items from public.bookings where id = $1`, [created.booking_id]);
  check('create_booking saves booking, items, voucher and consent together', created.created === true && Number(createdRow.items) === 1 && Number(createdRow.amount_due) === 50 && createdRow.terms_version === '2026-09-09' && createdRow.privacy_version === '2026-09-28' && Boolean(createdRow.terms_accepted_at));
  const again = await one(`select * from public.create_booking($1::date, 2, ${customer}, 'BK-ATOM3', 200, null, 'idem-atom2', null, $2::jsonb)`, [future, items]);
  check('same idempotency key returns the existing booking, nothing new saved', again.booking_id === created.booking_id && again.created === false && Number((await one(`select count(*) as n from public.booking_items where booking_id = $1`, [created.booking_id])).n) === 1);
  await expectError('create_booking refuses a booking without items', `select * from public.create_booking('${future}', 2, ${customer}, 'BK-ATOM4', 200, null, null, null, '[]'::jsonb)`, /At least one booking item/);

  // ── Ticket email claim ──────────────────────────────────────────────────
  const t1 = (await one(`select public.claim_ticket_email($1) as r`, [created.booking_id])).r;
  const t2 = (await one(`select public.claim_ticket_email($1) as r`, [created.booking_id])).r;
  check('first sender claims the ticket email, a simultaneous one is told IN_PROGRESS', t1 === 'CLAIMED' && t2 === 'IN_PROGRESS');
  await db.query(`select public.finish_ticket_email($1, false)`, [created.booking_id]);
  check('a failed send releases the claim for a retry', (await one(`select public.claim_ticket_email($1) as r`, [created.booking_id])).r === 'CLAIMED');
  await db.query(`select public.finish_ticket_email($1, true)`, [created.booking_id]);
  check('after a successful send, retries get ALREADY_SENT', (await one(`select public.claim_ticket_email($1) as r`, [created.booking_id])).r === 'ALREADY_SENT');
  const pf = await reserve('BK-PF', 2, 100);
  await db.query(`update public.bookings set status = 'PAYMENT_FAILED', payment_failed_at = now() where id = $1`, [pf]);
  await one(`select * from public.hold_booking_for_payment($1, 15, 48)`, [pf]);
  check('retrying a failed payment clears payment_failed_at', (await one(`select payment_failed_at from public.bookings where id = $1`, [pf])).payment_failed_at === null);

  // ── New seating map ─────────────────────────────────────────────────────
  const activeSpots = await rows(`select number, type, capacity from public.venue_spots where active`);
  check('new map: 16 huts for 14 people and 14 tables for 6 (T13 and T14 added in 20261014)', activeSpots.filter(s => s.type === 'hut' && s.capacity === 14 && /^H\d+$/.test(s.number)).length === 16 && activeSpots.filter(s => s.type === 'table' && s.capacity === 6 && /^T\d+$/.test(s.number)).length === 14 && activeSpots.length === 30, `${activeSpots.length} active`);
  const moved = await rows(`select number, x_percent::float as x, y_percent::float as y from public.venue_spots where number in ('T1', 'T8', 'T13', 'T14') order by number`);
  check('tables T1–T8 moved again (20261015) and T13, T14 placed on the map', JSON.stringify(moved) === JSON.stringify([{ number: 'T1', x: 57.15, y: 32.21 }, { number: 'T13', x: 46.16, y: 65.96 }, { number: 'T14', x: 43.79, y: 61.78 }, { number: 'T8', x: 62.78, y: 23.42 }]), JSON.stringify(moved));
  const retired = await rows(`select id from public.venue_spots where not active`);
  check('old map spots are retired, not deleted', retired.length === 28);
  const seatBooking = await reserve('BK-SEAT', 2, 100);
  await expectError('a retired spot cannot be booked', `select public.reserve_booking_spots('${seatBooking}', '${future}', array['${retired[0].id}']::uuid[])`, /seating spots is invalid/);

  // Party huts are held by time of day: back-to-back parties can share a hut
  check('a party holds its hut for its slot plus 15 minutes either side', (await one(`select public.spot_hold_window('hut', '09:30–11:30')::text as w`)).w === '[555,705)');
  check('day visitors and tables hold a spot all day', (await one(`select public.spot_hold_window('hut', null)::text as a, public.spot_hold_window('table', '09:30–11:30')::text as b`)).a === '[0,1440)' && (await one(`select public.spot_hold_window('table', '09:30–11:30')::text as b`)).b === '[0,1440)');
  const partyHut = (await one(`select id from public.venue_spots where active and number = 'H16'`)).id;
  const partyTable = (await one(`select id from public.venue_spots where active and number = 'T12'`)).id;
  const party = async (ref, slot) => (await one(`select public.reserve_capacity($1::date, 12, ${customer}, $2, 100, $3) as id`, [future, ref, slot])).id;
  const seat = (id, spot) => db.query(`select public.reserve_booking_spots($1, $2::date, array[$3]::uuid[])`, [id, future, spot]);
  await seat(await party('BK-HUT-A', '09:30–11:30'), partyHut);
  let shared = true;
  try { await seat(await party('BK-HUT-B', '12:00–14:00'), partyHut); } catch { shared = false; }
  check('a party in the next slot can book the same hut', shared);
  await expectError('a second party in the same slot cannot book that hut', `select public.reserve_booking_spots('${await party('BK-HUT-C', '09:30–11:30')}', '${future}', array['${partyHut}']::uuid[])`, /just taken/);
  await expectError('a day visitor cannot book a hut that has a party', `select public.reserve_booking_spots('${await reserve('BK-HUT-DV', 2, 100)}', '${future}', array['${partyHut}']::uuid[])`, /just taken/);
  await seat(await party('BK-TABLE-A', '09:30–11:30'), partyTable);
  await expectError('a table is booked for the whole day, even by a party', `select public.reserve_booking_spots('${await party('BK-TABLE-B', '14:30–16:30')}', '${future}', array['${partyTable}']::uuid[])`, /just taken/);
  const seatingReport = (await one(`select public.admin_report_data($1::date, $1::date, 'visit') as r`, [future])).r.seating;
  check('report totals count only the current map', Number(seatingReport.hutTotal) === 16 && Number(seatingReport.tableTotal) === 14, JSON.stringify(seatingReport));

  // ── Specials ────────────────────────────────────────────────────────────
  // A Saturday and the Sunday after it, at least a week from now.
  const weekend = await one(`select d::date::text as sat, (d + 1)::date::text as sun from (select (now() at time zone 'Africa/Johannesburg')::date + 7 + ((6 - extract(dow from (now() at time zone 'Africa/Johannesburg')::date + 7)::int + 7) % 7) as d) x`);
  const special = (await one(`insert into public.specials (type, title, paid_tickets, free_tickets, pricing, free_meals, included_meals, valid_weekdays, stock_limit, max_per_booking)
    values ('tickets_and_meals', 'Family Package', '[{"itemId":"day-no-water-adult","quantity":2},{"itemId":"day-water-child","quantity":2}]', '[]', '{"type":"fixed-price","price":660}', 0, '[{"name":"Pizza","quantity":1}]', '[6,0]', 2, 1)
    returning id`)).id;
  const specialItems = JSON.stringify([{ quantity: 4, price_per_unit: 165, subtotal: 660, metadata: { name: 'Family Package tickets', isPerson: true } }]);
  const bookSpecial = (ref, date, specials) => one(`select * from public.create_booking($1::date, 4, ${customer}, $2, 660, null, null, null, $3::jsonb, array[]::uuid[], null, null, $4::jsonb)`, [date, ref, specialItems, JSON.stringify(specials)]);
  const forged = { title: 'Family Package', type: 'tickets_and_meals', pricing: { type: 'fixed-price', price: 0 }, paid_tickets: [], free_tickets: [{ itemId: 'day-water-adult', quantity: 50 }], free_meals: 99, included_meals: [{ name: 'Pizza', quantity: 99 }] };

  const sunday = await bookSpecial('BK-SP-SUN1', weekend.sun, [{ id: special, quantity: 1, snapshot: forged }]);
  check('a Saturday/Sunday special can be booked on a Sunday', sunday.created === true);
  const saved = (await one(`select snapshot from public.booking_specials where booking_id = $1`, [sunday.booking_id])).snapshot;
  check('the saved special comes from the specials table, not the request', Number(saved.pricing.price) === 660 && saved.free_tickets.length === 0 && saved.free_meals === 0 && saved.included_meals[0].quantity === 1 && saved.paid_tickets.length === 2, JSON.stringify(saved));
  await bookSpecial('BK-SP-SUN2', weekend.sun, [{ id: special, quantity: 1, snapshot: forged }]);
  await expectError('the daily stock limit is enforced on that day', `select * from public.create_booking('${weekend.sun}', 4, ${customer}, 'BK-SP-SUN3', 660, null, null, null, '${specialItems}'::jsonb, array[]::uuid[], null, null, '${JSON.stringify([{ id: special, quantity: 1 }])}'::jsonb)`, /sold out/);
  const saturday = await bookSpecial('BK-SP-SAT1', weekend.sat, [{ id: special, quantity: 1 }]);
  check('the stock limit is per day: Saturday still has stock after Sunday sold out', saturday.created === true);
  const weekday = (await one(`select ($1::date + 2)::text as d`, [weekend.sun])).d; // Tuesday
  await expectError('a weekend-only special is refused on a weekday', `select * from public.create_booking('${weekday}', 4, ${customer}, 'BK-SP-TUE', 660, null, null, null, '${specialItems}'::jsonb, array[]::uuid[], null, null, '${JSON.stringify([{ id: special, quantity: 1 }])}'::jsonb)`, /not valid on this day of the week/);
  check('7 is also accepted as Sunday, and an empty list means every day', (await one(`select public.special_valid_on_weekday('[7]', $1::date) as a, public.special_valid_on_weekday('[]', $2::date) as b, public.special_valid_on_weekday('[6]', $1::date) as c`, [weekend.sun, weekday])).a === true && (await one(`select public.special_valid_on_weekday('[]', $1::date) as b`, [weekday])).b === true && (await one(`select public.special_valid_on_weekday('[6]', $1::date) as c`, [weekend.sun])).c === false);
  await expectError('a quantity below 1 is refused', `select * from public.create_booking('${weekend.sat}', 4, ${customer}, 'BK-SP-ZERO', 660, null, null, null, '${specialItems}'::jsonb, array[]::uuid[], null, null, '${JSON.stringify([{ id: special, quantity: 0 }])}'::jsonb)`, /Invalid special quantity/);
  // A lapsed Saturday booking can be revived while Sunday is sold out (stock counted per day).
  await lapse(saturday.booking_id);
  r = await one(`select * from public.set_booking_payment_status($1, 'PAID', 'PAYFAST')`, [saturday.booking_id]);
  check('reviving a lapsed booking checks only that day\'s stock', r.ok === true, `${r.reason}: ${r.detail}`);
  // ── Imported (booking book) bookings in reports ─────────────────────────
  const importedBooking = (await one(`select * from public.create_booking($1::date, 4, ${customer}, 'IM-REPORT-1', 900, null, null, null, $2::jsonb)`, [weekend.sat, specialItems])).booking_id;
  await db.query(`update public.bookings set status = 'PAID', payment_method = 'IMPORTED', notes = 'IMPORTED_FROM_BOOK', expires_at = null where id = $1`, [importedBooking]);
  const today = (await one(`select (now() at time zone 'Africa/Johannesburg')::date::text as d`)).d;
  const byVisit = (await one(`select public.admin_report_data($1::date, $1::date, 'visit') as r`, [weekend.sat])).r;
  const byBooked = (await one(`select public.admin_report_data($1::date, $1::date, 'booked') as r`, [today])).r;
  check('imported bookings count in reports by visit date', byVisit.bookings.some(b => b.reference === 'IM-REPORT-1'));
  check('imported bookings are left out of reports by booking date (created when imported)', !byBooked.bookings.some(b => b.reference === 'IM-REPORT-1') && byBooked.bookings.length > 0);
  const tomorrow = (await one(`select ($1::date + 1)::text as d`, [today])).d;
  const nextDay = (await one(`select public.admin_report_data($1::date, $1::date, 'booked') as r`, [tomorrow])).r;
  check('previous-period cash collected leaves imported bookings out', Number(nextDay.previous.collected) === Number(byBooked.bookings.filter(b => ['PAID', 'CONFIRMED'].includes(b.status) && b.payment_method !== 'IMPORTED').reduce((sum, b) => sum + Number(b.amount_due ?? Number(b.total_amount) - Number(b.voucher_amount_used || 0)), 0)), `${nextDay.previous.collected}`);

  // ── Per-special statistics in reports ───────────────────────────────────
  // 10% off 2 adults (R230 → R207 each), plus a free toddler (R110) and a pizza, booked twice in one booking.
  const statsSpecial = (await one(`insert into public.specials (type, title, paid_tickets, free_tickets, pricing, included_meals, valid_weekdays, max_per_booking)
    values ('discount', 'Stats Special', '[{"itemId":"day-water-adult","quantity":2}]', '[{"itemId":"day-water-toddler","quantity":1}]', '{"type":"percentage","discount":10}', '[{"name":"Pizza","quantity":1}]', '[]', 5)
    returning id`)).id;
  const statsItems = (bundles) => JSON.stringify([
    { quantity: 2 * bundles, price_per_unit: 207, subtotal: 414 * bundles, metadata: { name: 'Adult (Special)', isPerson: true, specialId: statsSpecial, specialRole: 'paid', fullPricePerUnit: 230 } },
    { quantity: bundles, price_per_unit: 0, subtotal: 0, metadata: { name: 'Toddler (Free)', isPerson: true, specialId: statsSpecial, specialRole: 'free', fullPricePerUnit: 110 } },
    { quantity: bundles, price_per_unit: 0, subtotal: 0, metadata: { name: 'Pizza - meal voucher', isPerson: false, specialId: statsSpecial, specialRole: 'meal' } },
  ]);
  const paidSpecialBooking = async (ref, date, bundles) => {
    const id = (await one(`select * from public.create_booking($1::date, 3, ${customer}, $2, $3, null, null, null, $4::jsonb, array[]::uuid[], null, null, $5::jsonb)`, [date, ref, 414 * bundles, statsItems(bundles), JSON.stringify([{ id: statsSpecial, quantity: bundles }])])).booking_id;
    await db.query(`update public.bookings set status = 'PAID', payment_method = 'PAYFAST', expires_at = null where id = $1`, [id]);
    for (let i = 0; i < bundles; i++) await db.query(`insert into public.meal_vouchers (booking_id, special_id, meal_uid, qr_token, visit_date, meal_name) values ($1, $2, $3, $4, $5::date, 'Pizza')`, [id, statsSpecial, `MEAL-${ref}-${i}`, `token-${ref}-${i}`, date]);
    return id;
  };
  await paidSpecialBooking('BK-STATS-IN', weekend.sat, 2);
  await paidSpecialBooking('BK-STATS-OUT', weekday, 1); // the Tuesday after: outside the weekend report
  const unpaidStats = (await one(`select * from public.create_booking($1::date, 3, ${customer}, 'BK-STATS-UNPAID', 414, null, null, null, $2::jsonb, array[]::uuid[], null, null, $3::jsonb)`, [weekend.sun, statsItems(1), JSON.stringify([{ id: statsSpecial, quantity: 1 }])])).booking_id;
  check('(unpaid special booking created)', Boolean(unpaidStats));
  const weekendStats = (await one(`select public.admin_report_data($1::date, $2::date, 'visit') as r`, [weekend.sat, weekend.sun])).r.specials.find(s => s.id === statsSpecial);
  check('special statistics count only paid bookings in the period, once each', weekendStats && Number(weekendStats.bookings) === 1 && Number(weekendStats.bundles_sold) === 2, JSON.stringify(weekendStats));
  check('special revenue works for a % off special', weekendStats && Number(weekendStats.revenue) === 828, JSON.stringify(weekendStats));
  check('special discount = normal price less price paid, free tickets included', weekendStats && Number(weekendStats.discount_value) === 312, JSON.stringify(weekendStats));
  check('special free tickets and meals are counted', weekendStats && Number(weekendStats.free_tickets) === 2 && Number(weekendStats.meals_issued) === 2, JSON.stringify(weekendStats));
  const noSales = (await one(`select public.admin_report_data($1::date, $1::date, 'visit') as r`, [(await one(`select ($1::date - 3)::text as d`, [weekend.sat])).d])).r.specials;
  check('a period with no sales shows no special statistics', noSales.length === 0, JSON.stringify(noSales));

  // ── Payments recorded on imported bookings ──────────────────────────────
  await db.query(`insert into public.payments (booking_id, amount, method, status, provider_reference) values ($1, 300, 'CASH', 'COMPLETE', 'IMPORTED · deposit'), ($1, 100, 'EFT', 'VOID', 'IMPORTED')`, [importedBooking]);
  const paidVisit = (await one(`select public.admin_report_data($1::date, $1::date, 'visit') as r`, [weekend.sat])).r;
  check('reports carry the payments recorded on an imported booking (voided ones left out)', Number(paidVisit.bookings.find(b => b.reference === 'IM-REPORT-1')?.amount_paid) === 300, JSON.stringify(paidVisit.bookings.find(b => b.reference === 'IM-REPORT-1')));
  const sunReport = (await one(`select public.admin_report_data($1::date, $1::date, 'visit') as r`, [weekend.sun])).r;
  const expectedCollected = paidVisit.bookings.filter(b => ['PAID', 'CONFIRMED'].includes(b.status)).reduce((sum, b) => sum + (b.payment_method === 'IMPORTED' ? Number(b.amount_paid) : Number(b.amount_due ?? Number(b.total_amount) - Number(b.voucher_amount_used || 0))), 0);
  check('previous-period cash collected counts what was paid on imported bookings', Number(sunReport.previous.collected) === expectedCollected && paidVisit.bookings.some(b => b.payment_method === 'IMPORTED'), `${sunReport.previous.collected} vs ${expectedCollected}`);
  const unpaidImported = (await one(`select * from public.create_booking($1::date, 4, ${customer}, 'IM-UNPAID-1', 900, null, null, null, $2::jsonb)`, [weekend.sat, specialItems])).booking_id;
  await db.query(`update public.bookings set status = 'PAID', payment_method = 'IMPORTED', notes = 'IMPORTED_FROM_BOOK', expires_at = null where id = $1`, [unpaidImported]);
  await expectError('an imported booking with nothing paid cannot be refunded its total', `select * from public.issue_booking_voucher('${unpaidImported}', null, 0, 'cancellation')`, /no paid amount/);
  const partRefund = await one(`select * from public.issue_booking_voucher($1, null, 0, 'cancellation')`, [importedBooking]);
  check('a part-paid imported booking is refunded only what was paid', Number(partRefund.original_amount) === 300 && Number(partRefund.paid_amount) === 300, JSON.stringify(partRefund));

  await db.query(`update public.specials set archived_at = now() where id = $1`, [special]);
  await expectError('an archived special is refused', `select * from public.create_booking('${weekend.sat}', 4, ${customer}, 'BK-SP-ARCH', 660, null, null, null, '${specialItems}'::jsonb, array[]::uuid[], null, null, '${JSON.stringify([{ id: special, quantity: 1 }])}'::jsonb)`, /no longer available/);

  // ── Online bookings left unpaid for 24 hours are deleted (20261016, 24 hours since 20261019) ─────
  const aged = async (ref, changes = '', expires = `now() - interval '1 hour'`) => {
    const id = await reserve(ref, 2, 100);
    await db.query(`update public.bookings set created_at = now() - interval '25 hours', expires_at = ${expires}${changes} where id = $1`, [id]);
    return id;
  };
  const oldOnline = await aged('BK-EXP-OLD');
  const oldFailed = await aged('BK-EXP-FAILED', `, status = 'PAYMENT_FAILED'`);
  const staffMade = await aged('BK-EXP-STAFF', `, payment_method = 'MANUAL_EFT'`, `'9999-12-31T23:59:59Z'`);
  await db.exec(`reset role`);
  const staffUser = (await one(`insert into auth.users (email) values ('staff@example.com') returning id`)).id;
  await db.exec(`set role service_role`);
  const staffSold = await aged('BK-EXP-SOLD', `, sold_by = '${staffUser}'`);
  const imported = await aged('IM-EXP-1');
  const withDeposit = await aged('BK-EXP-DEPOSIT');
  await db.query(`insert into public.payments (booking_id, amount, method, status, provider_reference) values ($1, 50, 'CASH', 'COMPLETE', 'IMPORTED · deposit')`, [withDeposit]);
  const withProof = await aged('BK-EXP-PROOF');
  await db.query(`insert into public.payment_proofs (booking_id, file_url, status) values ($1, 'proof.pdf', 'PENDING')`, [withProof]);
  const flagged = await aged('BK-EXP-FLAG', `, attention_reason = 'Money arrived late'`);
  const recent = await reserve('BK-EXP-NEW', 2, 100);
  await db.query(`update public.bookings set created_at = now() - interval '23 hours' where id = $1`, [recent]);
  const stillHeld = await aged('BK-EXP-HELD', '', `now() - interval '10 minutes'`);
  // An EFT booking made before the change keeps the 48 hours it was promised.
  const promised48 = await aged('BK-EXP-48H', '', `now() + interval '18 hours'`);
  const paidOld = await aged('BK-EXP-PAID', `, status = 'PAID'`);
  const expired = (await one(`select public.expire_online_unpaid_bookings() as n`)).n;
  const state = async id => one(`select status, deleted_at is not null as deleted, delete_reason from public.bookings where id = $1`, [id]);
  check('an online booking unpaid after 24 hours is deleted (cancelled and hidden)', (await state(oldOnline)).deleted === true && (await state(oldOnline)).status === 'CANCELLED' && /24 hours/.test((await state(oldOnline)).delete_reason), JSON.stringify(await state(oldOnline)));
  check('...and so is one whose online payment failed', (await state(oldFailed)).deleted === true);
  for (const [label, id] of [['a booking staff added (Add booking)', staffMade], ['a booking staff sold', staffSold], ['an imported booking', imported], ['a booking with a deposit recorded', withDeposit], ['a booking with a proof under review', withProof], ['a booking on the Needs attention list', flagged], ['a booking made under 24 hours ago', recent], ['a booking whose payment window ended under 30 minutes ago', stillHeld], ['a booking still inside a longer payment window (made before the change to 24 hours)', promised48], ['a paid booking', paidOld]]) {
    check(`${label} is never deleted automatically`, (await state(id)).deleted === false, JSON.stringify(await state(id)));
  }
  check('the clean-up reports how many it deleted, and logs each one', Number(expired) >= 2 && Number((await one(`select count(*) as n from public.admin_audit_log where action = 'AUTO_DELETE_UNPAID_BOOKING' and entity_id = $1`, [oldOnline])).n) === 1, `${expired}`);
  check('running it again deletes nothing more', Number((await one(`select public.expire_online_unpaid_bookings() as n`)).n) === 0);

  // ── One QR code per booking: check in a group, or part of it (20261017) ──
  const jhbToday = (await one(`select (now() at time zone 'Africa/Johannesburg')::date::text as d`)).d;
  const groupBooking = async (ref, people, changes = `status = 'PAID', expires_at = null`) => {
    const id = await reserve(ref, people, 100 * people);
    await db.query(`update public.bookings set visit_date = $2::date, ${changes} where id = $1`, [id, jhbToday]);
    for (let i = 0; i < people; i++) {
      await db.query(`insert into public.tickets (booking_id, ticket_uid, visit_date, qr_token, issued_at) values ($1, $2, $3::date, $4, now() + ($5 || ' seconds')::interval)`, [id, `TKT-${ref}-${i}`, jhbToday, `token-${ref}-${i}`, String(i)]);
    }
    return id;
  };
  const checkIn = (id, count, device = 'gate-1') => one(`select * from public.check_in_booking($1, $2, null, $3)`, [id, count, device]);
  const family = await groupBooking('BK-GRP-1', 6);
  let group = await checkIn(family, 4);
  check('a group can check in part of the booking (4 of 6)', group.ok === true && group.checked_in.length === 4 && group.used === 4 && group.total === 6, JSON.stringify(group));
  check('the first tickets issued are the ones used', JSON.stringify(group.checked_in) === JSON.stringify(['TKT-BK-GRP-1-0', 'TKT-BK-GRP-1-1', 'TKT-BK-GRP-1-2', 'TKT-BK-GRP-1-3']), JSON.stringify(group.checked_in));
  group = await checkIn(family, 5);
  check('the same QR code checks in the rest later, never more than booked', group.ok === true && group.checked_in.length === 2 && group.used === 6, JSON.stringify(group));
  group = await checkIn(family, 1);
  check('a full booking is not checked in again', group.ok === false && group.reason === 'ALL_USED' && group.used === 6, JSON.stringify(group));
  check('each person checked in gets a scan record', Number((await one(`select count(*) as n from public.ticket_scans s join public.tickets t on t.id = s.ticket_id where t.booking_id = $1 and s.result_status = 'APPROVED' and s.device_id = 'gate-1'`, [family])).n) === 6);
  const unpaidStaff = await groupBooking('BK-GRP-UNPAID', 2, `status = 'UNPAID', sold_by = '${staffUser}', payment_method = 'MANUAL_EFT', expires_at = '9999-12-31T23:59:59Z'`);
  check('an unpaid booking that still holds its places can be checked in', (await checkIn(unpaidStaff, 2)).ok === true);
  const lapsed = await groupBooking('BK-GRP-LAPSED', 2, `status = 'UNPAID', expires_at = now() - interval '1 hour'`);
  check('an unpaid online booking whose payment window ended cannot', (await checkIn(lapsed, 1)).reason === 'NOT_ACTIVE');
  const deletedGroup = await groupBooking('BK-GRP-DELETED', 2, `status = 'CANCELLED', deleted_at = now()`);
  check('a deleted or cancelled booking cannot', (await checkIn(deletedGroup, 1)).reason === 'CANCELLED');
  const tomorrowGroup = await groupBooking('BK-GRP-TOMORROW', 2);
  await db.query(`update public.bookings set visit_date = visit_date + 1 where id = $1`, [tomorrowGroup]);
  check('a booking for another day cannot', (await checkIn(tomorrowGroup, 1)).reason === 'WRONG_DATE');
  const noTickets = await reserve('BK-GRP-NONE', 2, 200);
  await db.query(`update public.bookings set visit_date = $2::date, status = 'PAID', expires_at = null where id = $1`, [noTickets, jhbToday]);
  check('a booking without tickets says so', (await checkIn(noTickets, 1)).reason === 'NO_TICKETS');
  await expectError('the number of people must be at least 1', `select * from public.check_in_booking('${family}', 0, null, null)`, /Invalid number/);
  await db.query(`update public.bookings set qr_token = 'booking-token-1' where id = $1`, [family]);
  await expectError('a booking QR code is unique', `update public.bookings set qr_token = 'booking-token-1' where id = '${unpaidStaff}'`, /duplicate key/);

  await db.exec(`reset role`);
  await db.exec(`set role anon`);
  await expectError('customers cannot check in bookings', `select * from public.check_in_booking('${family}', 1, null, null)`, /permission denied/);
  await db.exec(`reset role`);
  await db.exec(`set role anon`);
  await expectError('customers cannot run the clean-up', `select public.expire_online_unpaid_bookings()`, /permission denied/);
  await db.exec(`reset role`);
  expect(failures).toEqual([]);
});
