// Database integration test: applies supabase/migrations to PGlite (in-process
// Postgres) behind a minimal Supabase shim (auth.uid(), roles, storage, realtime
// publication), then exercises the job workflow, concurrency and RLS as
// different users. Run with: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const db = new PGlite({ extensions: { pgcrypto } });

const shim = `
create role anon nologin; create role authenticated nologin;
grant usage on schema public to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on sequences to anon, authenticated;
create role service_role nologin;
create schema auth;
create table auth.users (id uuid primary key, email text, phone text, encrypted_password text,
  raw_user_meta_data jsonb default '{}'::jsonb, banned_until timestamptz);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid);
create table auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid);
create table auth.refresh_tokens (id bigserial primary key, user_id varchar(255));
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to authenticated; grant execute on function auth.uid() to authenticated;
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
grant usage on schema storage to authenticated; grant all on storage.objects to authenticated;
create publication supabase_realtime;
`;

let failures = 0;
const ok = (msg) => console.log('  ok  ', msg);
const bad = (msg) => { failures++; console.log('  FAIL', msg); };

async function as(user, sql, params) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${user ?? ''}', false);`);
  if (user) await db.exec('set role authenticated;');
  try {
    return await db.query(sql, params);
  } finally {
    await db.exec('reset role;');
  }
}
async function expectOk(label, user, sql, params) {
  try { const r = await as(user, sql, params); ok(label); return r; }
  catch (e) { bad(`${label}: ${e.message}`); return null; }
}
async function expectErr(label, user, sql, params, pattern) {
  try { await as(user, sql, params); bad(`${label}: expected an error`); }
  catch (e) { (pattern && !pattern.test(e.message)) ? bad(`${label}: wrong error "${e.message}"`) : ok(`${label} → "${e.message}"`); }
}


// ---------------------------------------------------------------------------
// Vehicle verification helpers
// ---------------------------------------------------------------------------
const PHOTO_KINDS = ['front', 'rear', 'left_side', 'right_side', 'interior', 'waste_compartment', 'number_plate'];
const DOC_KINDS = ['registration', 'insurance', 'roadworthiness'];
const CHECK_ITEMS = ['clean_and_hygienic', 'mechanical_condition', 'no_significant_damage', 'roadworthy', 'waste_storage_capacity', 'leak_proof', 'safety_equipment', 'regulatory_compliant'];
const checklist = (overrides = {}) => JSON.stringify(Object.fromEntries(CHECK_ITEMS.map((k) => [k, overrides[k] ?? true])));
const vehicleOf = async (user) => (await as(user, 'select * from vehicles where is_current')).rows[0];
let fileSeq = 0;

async function uploadPhoto(user, vid, kind, w = 1200, h = 900) {
  const p = `${user}/${vid}/photos/${kind}/${++fileSeq}.jpg`;
  await as(user, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [p]);
  return as(user, 'select register_vehicle_photo($1,$2,$3,$4,$5)', [vid, kind, p, w, h]);
}
async function uploadDoc(user, vid, kind, expires) {
  const p = `${user}/${vid}/documents/${kind}/${++fileSeq}.pdf`;
  await as(user, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [p]);
  return as(user, `select register_vehicle_document($1,$2,$3,'application/pdf','DOC-${fileSeq}',$4::date)`, [vid, kind, p, expires]);
}
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function fillApplication(user, type, plate) {
  const v = await vehicleOf(user);
  await as(user, `select save_vehicle_details($1,$2,'Apsonic','Cargo',$3,2021,'Blue')`, [v.id, type, plate]);
  for (const k of PHOTO_KINDS) await uploadPhoto(user, v.id, k);
  for (const k of DOC_KINDS) await uploadDoc(user, v.id, k, k === 'registration' ? null : inDays(200));
  return v.id;
}
async function approveAsOps(vid, physical) {
  await as(U.ops, 'select start_vehicle_review($1)', [vid]);
  await as(U.ops, `select record_vehicle_inspection($1,'remote',$2::jsonb)`, [vid, checklist()]);
  if (physical) await as(U.ops, `select record_vehicle_inspection($1,'physical',$2::jsonb,'Kasoa yard')`, [vid, checklist()]);
  await as(U.ops, 'select approve_vehicle($1)', [vid]);
}
async function verifyVehicle(user, type, plate) {
  try {
    const vid = await fillApplication(user, type, plate);
    await as(user, 'select submit_vehicle_application($1)', [vid]);
    await approveAsOps(vid, type.endsWith('truck'));
  } catch (e) { bad(`verifyVehicle ${type}: ${e.message}`); }
}

await db.exec(shim);
for (const f of fs.readdirSync(migrationsDir).sort()) {
  const sql = fs.readFileSync(path.join(migrationsDir, f), 'utf8').replace(/create extension[^;]*;/gi, '');
  try { await db.exec(sql); console.log('migration applied:', f); }
  catch (e) { console.log('MIGRATION ERROR in', f, '\n', e.message, e.position ? `at ${e.position}` : ''); process.exit(1); }
}

const U = {
  cust: '11111111-1111-1111-1111-111111111111',
  cust2: '22222222-2222-2222-2222-222222222222',
  col: '33333333-3333-3333-3333-333333333333',
  col2: '44444444-4444-4444-4444-444444444444',
  ops: '55555555-5555-5555-5555-555555555555',
  truck: '66666666-6666-6666-6666-666666666666',
};
for (const id of Object.values(U)) await db.query('insert into auth.users (id) values ($1)', [id]);

console.log('\n# Registration');
await expectOk('customer registers', U.cust, `select register_profile('customer','Ama Mensah','+233241234567')`);
await expectOk('second customer registers', U.cust2, `select register_profile('customer','Kofi Owusu','+233201234567')`);
await expectOk('collector registers', U.col, `select register_profile('collector','Yaw Boateng','+233551234567',null,'tricycle','GR 1234-24')`);
await expectOk('collector 2 registers', U.col2, `select register_profile('collector','Kwame Asare','+233271234567',null,'tricycle')`);
await expectOk('truck collector registers', U.truck, `select register_profile('collector','Esi Truck','+233261234567',null,'medium_truck')`);
await expectErr('cannot self-register ops', U.ops, `select register_profile('ops','Mallory','+233241111111')`, [], /cannot be self-registered/);
await expectErr('invalid phone rejected', U.ops, `select register_profile('customer','Bad Phone','0241234567')`);
await expectOk('ops registers as customer', U.ops, `select register_profile('customer','Dispatch Lead','+233241111111')`);
await db.query(`update public.profiles set role='ops' where id=$1`, [U.ops]);
await expectErr('customer cannot change own role', U.cust, `update profiles set role='ops' where id=auth.uid()`, [], /permission denied/);
(await vehicleOf(U.col))?.status === 'not_submitted' ? ok('collector registration opens a vehicle application') : bad('no vehicle draft created');
(await vehicleOf(U.col))?.registration_number === 'GR 1234-24' ? ok('registration plate carried into the application') : bad('plate not carried');

console.log('\n# Pickup request');
const reqSql = `select * from create_pickup_request($1::uuid,'household','basic','kasoa','12 Market Rd','Near Total',5.53,-0.42,'bags by gate',null,'cash')`;
const created = await expectOk('customer creates request', U.cust, reqSql, ['aaaaaaaa-0000-0000-0000-000000000001']);
const job = created?.rows[0];
console.log('    ref', job?.reference, 'estimate', job?.estimate_min_ghs, '-', job?.estimate_max_ghs);
job?.estimate_min_ghs === null && job?.estimate_max_ghs === null ? ok('new request stores no price estimate') : bad('price estimate stored on new request');
await expectErr('customer cannot read service prices', U.cust, 'select price_min_ghs from service_categories', [], /permission denied/);
await expectOk('customer can read service catalogue without prices', U.cust, 'select code, name, features, quote_only from service_categories');
(await as(U.cust, `select features from service_categories where code='basic'`)).rows[0].features.includes('Affordable pricing') ? bad('pricing copy still seeded') : ok('price wording removed from service features');
await expectOk('request without a payment method (no upfront payment choice)', U.cust,
  `select create_pickup_request(gen_random_uuid(),'household','basic','kasoa','14 Market Rd',null,null,null,null,null)`);
const again = await expectOk('retried submission is idempotent', U.cust, reqSql, ['aaaaaaaa-0000-0000-0000-000000000001']);
again?.rows[0]?.id === job?.id ? ok('same job returned') : bad('duplicate job created');
await expectErr('unserved locality rejected', U.cust,
  `select create_pickup_request(gen_random_uuid(),'household','basic','accra','x addr',null,null,null,null,null,'cash')`, [], /violates|serve/);
await expectErr('collector cannot create request', U.col,
  `select create_pickup_request(gen_random_uuid(),'household','basic','kasoa','x addr',null,null,null,null,null,'cash')`, [], /Only customers/);
await expectErr('customer cannot update job directly', U.cust, `update jobs set status='completed' where id=$1 returning id`, [job.id]);
const other = await as(U.cust2, 'select count(*)::int n from jobs');
other.rows[0].n === 0 ? ok('other customer sees 0 jobs') : bad('RLS leak to other customer');
const colSees = await as(U.col, 'select count(*)::int n from jobs');
colSees.rows[0].n === 0 ? ok('collector cannot select open job rows directly') : bad('open job rows visible to collector');

console.log('\n# Verification gating');
(await as(U.col, 'select count(*)::int n from available_jobs()')).rows[0].n === 0 ? ok('unverified collector sees no jobs') : bad('unverified sees jobs');
await expectErr('unverified cannot go online', U.col, 'select set_availability(true)', [], /Submit your vehicle/);
await expectErr('unverified cannot claim', U.col, 'select claim_job($1)', [job.id], /not eligible/);
await expectErr('collector cannot approve self', U.col, `select set_collector_status($1,'approved')`, [U.col], /Only dispatch/);
for (const c of [U.col, U.col2, U.truck]) await as(U.ops, `select set_collector_status($1,'approved')`, [c]);
ok('dispatch approved collector accounts');
await expectErr('approved account without verified vehicle still cannot go online', U.col, 'select set_availability(true)', [], /Submit your vehicle/);
await expectErr('dispatch cannot assign a collector without a verified vehicle', U.ops, 'select assign_job($1,$2)', [job.id, U.col], /verified vehicle/);
await verifyVehicle(U.col, 'tricycle', 'GR 1234-24');
await verifyVehicle(U.col2, 'tricycle', 'GR 5678-24');
await verifyVehicle(U.truck, 'medium_truck', 'AS 4321-22');
ok('three collectors verified end to end');
await expectOk('collector goes online', U.col, 'select set_availability(true)');
await expectOk('collector 2 goes online', U.col2, 'select set_availability(true)');
await expectOk('truck goes online', U.truck, 'select set_availability(true)');
const avail = await as(U.col, 'select * from available_jobs()');
avail.rows.length >= 1 && avail.rows[0].approx_latitude === 5.53 ? ok('approved collector sees job, rounded coords') : bad('available_jobs: ' + JSON.stringify(avail.rows));
'address' in (avail.rows[0] ?? {}) ? bad('address leaked in available_jobs') : ok('address withheld from open listing');
'estimate_min_ghs' in (avail.rows[0] ?? {}) ? bad('price in available_jobs') : ok('no price in open listing');
(await as(U.truck, 'select count(*)::int n from available_jobs()')).rows[0].n === 0 ? ok('medium truck does not see Basic jobs') : bad('vehicle filter broken');

console.log('\n# Atomic claim');
await expectOk('collector 1 claims', U.col, 'select claim_job($1)', [job.id]);
await expectErr('collector 2 loses the race', U.col2, 'select claim_job($1)', [job.id], /already been taken/);
(await as(U.col2, 'select count(*)::int n from jobs')).rows[0].n === 0 ? ok('loser cannot read the job') : bad('loser reads job');
(await as(U.col, 'select count(*)::int n from jobs')).rows[0].n === 1 ? ok('winner reads the job') : bad('winner cannot read job');
(await as(U.cust, 'select count(*)::int n from profiles')).rows[0].n === 2 ? ok('customer can now see collector profile') : bad('customer profile visibility');

console.log('\n# Workflow transitions');
await expectErr('cannot skip to arrived', U.col, `select advance_job($1,'arrived')`, [job.id], /not available/);
await expectErr('other collector cannot advance', U.col2, `select advance_job($1,'en_route')`, [job.id], /not available/);
await expectOk('en route', U.col, `select advance_job($1,'en_route')`, [job.id]);
await expectOk('arrived (with location)', U.col, `select advance_job($1,'arrived',5.531,-0.421)`, [job.id]);
await expectErr('collecting needs before photo', U.col, `select advance_job($1,'collecting')`, [job.id], /before-collection photo/);
await expectErr('photo path must match job/kind', U.col, `select add_pickup_photo($1,'before','wrong/before/x.jpg')`, [job.id], /Invalid photo path/);
await expectErr('after photo not allowed yet', U.col, `select add_pickup_photo($1,'after',$2)`, [job.id, `${job.id}/after/a.jpg`], /while collecting/);
await expectOk('before photo registered', U.col, `select add_pickup_photo($1,'before',$2)`, [job.id, `${job.id}/before/b.jpg`]);
await expectOk('collecting', U.col, `select advance_job($1,'collecting')`, [job.id]);
await expectErr('complete needs after photo', U.col, `select advance_job($1,'completed')`, [job.id], /after-collection photo/);
await expectOk('after photo registered', U.col, `select add_pickup_photo($1,'after',$2)`, [job.id, `${job.id}/after/a.jpg`]);
await expectOk('completed', U.col, `select advance_job($1,'completed')`, [job.id]);
await expectErr('customer cannot cancel completed job', U.cust, `select cancel_job($1,'changed mind')`, [job.id], /no longer be cancelled/);

console.log('\n# Payments, ratings, stats, notifications');
await expectErr('customer cannot record payment', U.cust, `select record_payment($1,30,'cash',null)`, [job.id], /Not allowed/);
await expectErr('card cannot be recorded manually', U.col, `select record_payment($1,30,'card',null)`, [job.id], /provider/);
await expectOk('collector records cash payment', U.col, `select record_payment($1,30,'cash',null)`, [job.id]);
(await as(U.cust, 'select status from payments')).rows[0]?.status === 'successful' ? ok('customer sees payment') : bad('payment not visible');
await expectOk('dispatch sets final amount', U.ops, 'select set_final_amount($1, 30)', [job.id]);
await expectOk('customer rates', U.cust, 'select rate_job($1, 5::smallint, $2)', [job.id, 'Great']);
await expectErr('cannot rate twice', U.cust, 'select rate_job($1, 4::smallint, null)', [job.id], /cannot be rated/);
const stats = await expectOk('collector stats', U.col, 'select * from collector_stats()');
console.log('    ', JSON.stringify(stats?.rows[0]));
await expectErr('collector cannot read others stats', U.col, 'select * from collector_stats($1)', [U.col2], /Not allowed/);
const notes = await as(U.cust, 'select title from notifications order by created_at');
console.log('    customer notifications:', notes.rows.map((r) => r.title).join(' | '));
notes.rows.length >= 5 ? ok('customer received status notifications') : bad('notifications missing');
(await as(U.col2, 'select count(*)::int n from notifications where job_id is not null')).rows[0].n === 0 ? ok('no job notifications leak to other collector') : bad('notification leak');
await expectOk('mark notifications read', U.cust, 'select mark_notifications_read()');

console.log('\n# Dispatch assignment, decline, cancel, failure');
const j2 = (await as(U.cust, `select * from create_pickup_request(gen_random_uuid(),'commercial','premium','kasoa','Shop 4 Station',null,null,null,null,null,'mobile_money')`)).rows[0];
await expectErr('cannot assign tricycle to Premium', U.ops, 'select assign_job($1,$2)', [j2.id, U.col], /not verified for this service/);
await expectOk('assign truck to Premium', U.ops, 'select assign_job($1,$2)', [j2.id, U.truck]);
await expectOk('truck declines assignment', U.truck, `select decline_job($1,'too far')`, [j2.id]);
(await as(U.ops, 'select status from jobs where id=$1', [j2.id])).rows[0].status === 'pending' ? ok('declined job back to pending') : bad('decline did not requeue');
(await as(U.truck, 'select count(*)::int n from available_jobs()')).rows[0].n === 0 ? ok('declined job hidden from decliner') : bad('declined job still listed');
await expectOk('reassign and accept', U.ops, 'select assign_job($1,$2)', [j2.id, U.truck]);
await expectOk('truck accepts assignment', U.truck, 'select accept_assignment($1)', [j2.id]);
await expectOk('truck reports problem', U.truck, `select report_problem($1,'Gate locked')`, [j2.id]);
await expectOk('dispatch reopens', U.ops, 'select reopen_job($1)', [j2.id]);
await expectOk('customer reschedules', U.cust, `select reschedule_job($1, now() + interval '1 day')`, [j2.id]);
await expectOk('customer cancels pending', U.cust, `select cancel_job($1,'No longer needed')`, [j2.id]);
const j3 = (await as(U.cust, `select * from create_pickup_request(gen_random_uuid(),'construction','industrial','kasoa','Site B',null,null,null,null,null,'cash')`)).rows[0];
j3.quote_required && j3.estimate_min_ghs === null ? ok('industrial request flagged quote-required, no price') : bad('industrial pricing');
(await as(U.truck, 'select count(*)::int n from available_jobs() where id=$1', [j3.id])).rows[0].n === 0 ? ok('quote-only jobs not self-claimable') : bad('quote job listed');


console.log('\n# Vehicle verification: collector rules');
const V = {
  bike: '77777777-7777-7777-7777-777777777777',
  rider: '88888888-8888-8888-8888-888888888888',
  dup: '99999999-9999-9999-9999-999999999999',
};
for (const id of Object.values(V)) await db.query('insert into auth.users (id) values ($1)', [id]);
await expectOk('rider registers', V.rider, `select register_profile('collector','Ama Rider','+233241230001',null,'tricycle','gr 9999-23')`);
await expectOk('second rider registers', V.dup, `select register_profile('collector','Kojo Dup','+233241230002',null,'tricycle')`);
await expectOk('bicycle rider registers', V.bike, `select register_profile('collector','Efua Bike','+233241230003',null,'bicycle')`);
const rv = await vehicleOf(V.rider);
await expectErr('incomplete application cannot be submitted', V.rider, 'select submit_vehicle_application($1)', [rv.id], /incomplete: make, model/);
await expectErr('bad year rejected', V.rider, `select save_vehicle_details($1,'tricycle','Apsonic','Cargo','GR 9999-23',1900,'Red')`, [rv.id], /year/);
await expectErr('motorised vehicle needs a registration number', V.rider, `select save_vehicle_details($1,'tricycle','Apsonic','Cargo','',2020,'Red')`, [rv.id], /registration number/);
await expectErr('invalid registration characters rejected', V.rider, `select save_vehicle_details($1,'tricycle','Apsonic','Cargo','GR#99',2020,'Red')`, [rv.id], /letters, numbers/);
await expectOk('rider saves vehicle details', V.rider, `select save_vehicle_details($1,'tricycle','Apsonic','Cargo','gr  9999-23',2020,'Red')`, [rv.id]);
(await vehicleOf(V.rider)).registration_number === 'GR 9999-23' ? ok('registration number normalised') : bad('registration not normalised');
await expectErr('other collector cannot edit this vehicle', U.col2, `select save_vehicle_details($1,'tricycle','X','Y','GR 1-1',2020,'Red')`, [rv.id], /not found/);
await expectErr('upload into another collector folder denied', U.col2, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [`${V.rider}/${rv.id}/photos/front/x.jpg`], /row-level security/);
await expectErr('upload with unknown photo kind denied', V.rider, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [`${V.rider}/${rv.id}/photos/selfie/x.jpg`], /row-level security/);
await expectErr('photo path must match vehicle and kind', V.rider, 'select register_vehicle_photo($1,$2,$3,1200,900)', [rv.id, 'front', `${V.rider}/${rv.id}/photos/rear/1.jpg`], /Invalid photo path/);
await expectErr('tiny photo rejected', V.rider, 'select register_vehicle_photo($1,$2,$3,300,200)', [rv.id, 'front', `${V.rider}/${rv.id}/photos/front/tiny.jpg`], /too small/);
for (const k of PHOTO_KINDS) await uploadPhoto(V.rider, rv.id, k);
ok('rider uploaded all seven photos');
await expectOk('replacing a photo overwrites it', V.rider, 'select 1', []);
await uploadPhoto(V.rider, rv.id, 'front', 1600, 1200);
(await as(V.rider, `select count(*)::int n from vehicle_photos where vehicle_id=$1`, [rv.id])).rows[0].n === 7 ? ok('still exactly one photo per view after replacement') : bad('photo replacement duplicated rows');
await expectErr('insurance without expiry rejected', V.rider, `select register_vehicle_document($1,'insurance',$2,'application/pdf',null,null)`, [rv.id, `${V.rider}/${rv.id}/documents/insurance/a.pdf`], /expiry date/);
await expectErr('expired insurance rejected', V.rider, `select register_vehicle_document($1,'insurance',$2,'application/pdf',null,$3::date)`, [rv.id, `${V.rider}/${rv.id}/documents/insurance/a.pdf`, inDays(-1)], /has expired/);
await expectErr('unsupported document type rejected', V.rider, `select register_vehicle_document($1,'insurance',$2,'image/gif',null,$3::date)`, [rv.id, `${V.rider}/${rv.id}/documents/insurance/a.gif`, inDays(100)], /photo or a PDF/);
await uploadDoc(V.rider, rv.id, 'registration', null);
await uploadDoc(V.rider, rv.id, 'insurance', inDays(20));
await expectErr('submission blocked until roadworthiness is uploaded', V.rider, 'select submit_vehicle_application($1)', [rv.id], /document:roadworthiness/);
await uploadDoc(V.rider, rv.id, 'roadworthiness', inDays(300));
await expectOk('complete application submitted', V.rider, 'select submit_vehicle_application($1)', [rv.id]);
(await vehicleOf(V.rider)).status === 'pending_verification' ? ok('status is Pending Verification') : bad('status after submit');
await expectErr('cannot edit details while pending', V.rider, `select save_vehicle_details($1,'tricycle','A','B','GR 9999-23',2020,'Red')`, [rv.id], /reviewing/);
await expectErr('cannot change photos while pending', V.rider, 'select register_vehicle_photo($1,$2,$3,1200,900)', [rv.id, 'front', `${V.rider}/${rv.id}/photos/front/late.jpg`], /reviewing/);
await expectErr('storage upload blocked while pending', V.rider, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [`${V.rider}/${rv.id}/photos/front/late.jpg`], /row-level security/);
await expectErr('submitted rider still cannot go online', V.rider, 'select set_availability(true)', [], /awaiting verification/);

console.log('\n# Vehicle verification: duplicate plates and bicycles');
const dv = await vehicleOf(V.dup);
await as(V.dup, `select save_vehicle_details($1,'tricycle','Apsonic','Cargo','GR 9999-23',2020,'Red')`, [dv.id]);
for (const k of PHOTO_KINDS) await uploadPhoto(V.dup, dv.id, k);
for (const k of DOC_KINDS) await uploadDoc(V.dup, dv.id, k, k === 'registration' ? null : inDays(200));
await expectErr('same plate cannot be submitted by another collector', V.dup, 'select submit_vehicle_application($1)', [dv.id], /already registered/);
const bv = await vehicleOf(V.bike);
await expectOk('bicycle saved without a registration number', V.bike, `select save_vehicle_details($1,'bicycle','Raleigh','Cargo',null,2022,'Green')`, [bv.id]);
for (const k of ['front', 'rear', 'left_side', 'right_side', 'waste_compartment']) await uploadPhoto(V.bike, bv.id, k);
await expectOk('bicycle submitted with five photos and no documents', V.bike, 'select submit_vehicle_application($1)', [bv.id]);

console.log('\n# Vehicle verification: dispatch review');
await expectErr('collector cannot start a review', V.rider, 'select start_vehicle_review($1)', [rv.id], /administrators/);
await expectErr('collector cannot approve own vehicle', V.rider, 'select approve_vehicle($1)', [rv.id], /administrators/);
await expectErr('customer cannot approve a vehicle', U.cust, 'select approve_vehicle($1)', [rv.id], /administrators/);
await expectErr('direct status update blocked', V.rider, `update vehicles set status='approved' where id=$1 returning id`, [rv.id], /permission denied/);
await expectErr('direct insert of approved vehicle blocked', V.rider, `insert into vehicles (collector_id, vehicle_type, status) values (auth.uid(),'tricycle','approved')`, [], /permission denied/);
await expectErr('approval requires review to have started', U.ops, 'select approve_vehicle($1)', [rv.id], /Start the review/);
await expectOk('dispatch starts review', U.ops, 'select start_vehicle_review($1)', [rv.id]);
(await vehicleOf(V.rider)).status === 'under_review' ? ok('status is Under Review') : bad('status after review start');
await expectErr('approval requires an inspection', U.ops, 'select approve_vehicle($1)', [rv.id], /inspection checklist/);
await expectErr('incomplete checklist rejected', U.ops, `select record_vehicle_inspection($1,'remote',$2::jsonb)`, [rv.id, JSON.stringify({ good_condition: true })], /every item/);
await expectErr('physical inspection needs a location', U.ops, `select record_vehicle_inspection($1,'physical',$2::jsonb)`, [rv.id, checklist()], /where the physical inspection/);
await expectOk('dispatch records a failed inspection (leaks)', U.ops, `select record_vehicle_inspection($1,'remote',$2::jsonb,null,'Compartment not sealed')`, [rv.id, checklist({ leak_proof: false })]);
await expectErr('vehicle failing a check cannot be approved', U.ops, 'select approve_vehicle($1)', [rv.id], /did not pass every check/);
await expectErr('request info needs a reason', U.ops, `select request_vehicle_info($1,'pls')`, [rv.id], /Explain/);
await expectOk('dispatch requests clearer photos', U.ops, `select request_vehicle_info($1,'Please retake the waste compartment photo showing the seal')`, [rv.id]);
const rvInfo = await vehicleOf(V.rider);
rvInfo.status === 'info_required' && /seal/.test(rvInfo.status_reason) ? ok('status is Additional Information Required, reason stored') : bad('info request state');
await expectOk('rider replaces compartment photo', V.rider, 'select 1');
await uploadPhoto(V.rider, rv.id, 'waste_compartment');
await expectOk('rider resubmits', V.rider, 'select submit_vehicle_application($1)', [rv.id]);
await expectOk('dispatch reviews again', U.ops, 'select start_vehicle_review($1)', [rv.id]);
await expectErr('inspection from before resubmission does not count', U.ops, 'select approve_vehicle($1)', [rv.id], /inspection checklist/);
await expectOk('dispatch records passing inspection', U.ops, `select record_vehicle_inspection($1,'remote',$2::jsonb)`, [rv.id, checklist()]);
await expectOk('dispatch requires physical inspection', U.ops, 'select set_vehicle_physical_inspection($1,true)', [rv.id]);
await expectErr('physical inspection required before approval', U.ops, 'select approve_vehicle($1)', [rv.id], /physical inspection/);
await expectOk('dispatch records physical inspection', U.ops, `select record_vehicle_inspection($1,'physical',$2::jsonb,'Kasoa yard','Brakes and lights checked')`, [rv.id, checklist()]);
await expectOk('dispatch approves', U.ops, 'select approve_vehicle($1)', [rv.id]);
(await vehicleOf(V.rider)).status === 'approved' ? ok('status is Approved') : bad('status after approval');
(await as(U.ops, 'select status from collector_profiles where collector_id=$1', [V.rider])).rows[0].status === 'approved' ? ok('approval also verifies the pending account') : bad('account not approved');
await expectOk('approved rider goes online', V.rider, 'select set_availability(true)');
(await as(V.rider, 'select count(*)::int n from vehicle_inspections')).rows[0].n === 0 ? ok('inspection notes hidden from collector') : bad('inspection leak');
(await as(V.rider, 'select count(*)::int n from vehicle_verification_events')).rows[0].n >= 8 ? ok('collector sees own verification history') : bad('history missing');
(await as(U.col, 'select count(*)::int n from vehicles where collector_id=$1', [V.rider])).rows[0].n === 0 ? ok('collectors cannot read other vehicles') : bad('vehicle RLS leak');
(await as(U.cust, 'select count(*)::int n from vehicles')).rows[0].n === 0 ? ok('customers cannot read vehicles') : bad('vehicle RLS leak to customer');
(await as(U.col, `select count(*)::int n from storage.objects where bucket_id='vehicle-files' and name like $1`, [`${V.rider}/%`])).rows[0].n === 0 ? ok('collectors cannot read other vehicle files') : bad('vehicle file read leak');
(await as(U.ops, `select count(*)::int n from storage.objects where bucket_id='vehicle-files' and name like $1`, [`${V.rider}/%`])).rows[0].n > 0 ? ok('dispatch can read vehicle files') : bad('dispatch cannot read files');
await expectErr('audit log is immutable', null, `update vehicle_verification_events set reason='x'`, [], /cannot be changed/);
const titles = (await as(V.rider, 'select title from notifications order by created_at')).rows.map((r) => r.title);
console.log('    rider notifications:', titles.join(' | '));
['Vehicle submitted for verification', 'Vehicle under review', 'More information needed', 'Vehicle approved'].every((t) => titles.includes(t))
  ? ok('rider notified at each stage') : bad('missing rider notifications');
(await as(U.ops, `select count(*)::int n from notifications where title='Vehicle awaiting verification'`)).rows[0].n >= 1 ? ok('dispatch notified of new submissions') : bad('ops not notified');
await expectOk('dispatch rejects the bicycle with a reason', U.ops, `select reject_vehicle($1,'Cargo box is open and cannot contain waste')`, [bv.id]);
(await vehicleOf(V.bike)).status === 'rejected' ? ok('status is Rejected') : bad('reject state');
await expectOk('rejected rider can fix and resubmit', V.bike, `select save_vehicle_details($1,'bicycle','Raleigh','Cargo Box',null,2022,'Green')`, [bv.id]);

console.log('\n# Vehicle verification: suspension, expiry, renewal, replacement');
const sj = (await as(U.cust, `select * from create_pickup_request(gen_random_uuid(),'household','basic','kasoa','7 Lake Rd',null,null,null,null,null)`)).rows[0];
await expectOk('dispatch assigns job to rider', U.ops, 'select assign_job($1,$2)', [sj.id, V.rider]);
await expectOk('dispatch suspends vehicle', U.ops, `select suspend_vehicle($1,'Reported spilling waste on the road')`, [rv.id]);
(await as(U.ops, 'select status, collector_id from jobs where id=$1', [sj.id])).rows[0].collector_id === null ? ok('suspension returns assigned job to queue') : bad('job not released');
(await as(U.ops, 'select is_available from collector_profiles where collector_id=$1', [V.rider])).rows[0].is_available === false ? ok('suspension takes rider offline') : bad('still online');
await expectErr('suspended rider cannot go online', V.rider, 'select set_availability(true)', [], /suspended/);
await expectErr('suspended rider cannot accept', V.rider, 'select claim_job($1)', [sj.id], /not eligible/);
await expectErr('suspended rider cannot be assigned', U.ops, 'select assign_job($1,$2)', [sj.id, V.rider], /verified vehicle/);
(await as(V.rider, 'select count(*)::int n from available_jobs()')).rows[0].n === 0 ? ok('suspended rider sees no jobs') : bad('suspended sees jobs');
await expectOk('dispatch reinstates', U.ops, `select reinstate_vehicle($1,'Seal replaced')`, [rv.id]);
await expectOk('reinstated rider goes online', V.rider, 'select set_availability(true)');
await expectOk('compliance check sends expiry reminder (insurance in 20 days)', U.ops, 'select run_vehicle_compliance_checks()');
(await as(V.rider, `select count(*)::int n from notifications where title='Vehicle document expiring soon'`)).rows[0].n === 1 ? ok('30-day reminder sent once') : bad('reminder missing');
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await as(V.rider, `select count(*)::int n from notifications where title='Vehicle document expiring soon'`)).rows[0].n === 1 ? ok('reminder not repeated') : bad('reminder repeated');
await as(null, `update vehicle_documents set expires_on = current_date - 1 where vehicle_id=$1 and kind='insurance'`, [rv.id]);
await expectErr('expired document blocks operation even before the daily job', V.rider, 'select claim_job($1)', [sj.id], /expired/);
await expectOk('compliance check expires the vehicle', U.ops, 'select run_vehicle_compliance_checks()');
(await vehicleOf(V.rider)).status === 'expired' ? ok('status is Expired') : bad('not expired');
(await as(U.ops, 'select is_available from collector_profiles where collector_id=$1', [V.rider])).rows[0].is_available === false ? ok('expired rider taken offline') : bad('expired still online');
await expectOk('rider uploads renewed insurance', V.rider, 'select 1');
await uploadDoc(V.rider, rv.id, 'insurance', inDays(365));
(await as(V.rider, `select pending_expires_on from vehicle_documents where vehicle_id=$1 and kind='insurance'`, [rv.id])).rows[0].pending_expires_on ? ok('renewal held for review, not applied directly') : bad('renewal applied without review');
await expectErr('collector cannot accept own renewal', V.rider, `select review_document_renewal($1,'insurance',true)`, [rv.id], /administrators/);
await expectOk('dispatch accepts renewal', U.ops, `select review_document_renewal($1,'insurance',true)`, [rv.id]);
(await vehicleOf(V.rider)).status === 'approved' ? ok('accepted renewal restores approval') : bad('not restored');
await expectOk('rider online again', V.rider, 'select set_availability(true)');
await expectOk('rider starts a replacement vehicle', V.rider, `select start_vehicle_application('medium_truck')`);
const nv = await vehicleOf(V.rider);
nv.id !== rv.id && nv.status === 'not_submitted' ? ok('replacement starts a new application') : bad('replacement');
(await as(V.rider, 'select count(*)::int n from vehicles')).rows[0].n === 2 ? ok('previous vehicle kept as history') : bad('history lost');
await expectErr('vehicle change requires re-verification before going online', V.rider, 'select set_availability(true)', [], /Submit your vehicle/);
await expectErr('vehicle cannot be changed via profile details', V.rider, `select update_collector_details('large_truck','GR 1-1','Kasoa')`, [], /Vehicle verification/);
await expectOk('service area still editable', V.rider, `select update_service_area('Kasoa New Market')`);
await expectOk('dispatch revokes an approved vehicle', U.ops, `select revoke_vehicle($1,'Insurance certificate found to be forged')`, [(await vehicleOf(U.col2)).id]);
await expectErr('revoked rider cannot go online', U.col2, 'select set_availability(true)', [], /not approved/);

console.log('\n# Storage policies');
await expectOk('customer uploads to own open job', U.cust, `insert into storage.objects (bucket_id,name) values ('pickup-photos',$1)`, [`${j3.id}/customer/p1.jpg`]);
await expectErr('customer cannot upload before-photo', U.cust, `insert into storage.objects (bucket_id,name) values ('pickup-photos',$1)`, [`${j3.id}/before/p1.jpg`], /row-level security/);
await expectErr('other customer cannot upload', U.cust2, `insert into storage.objects (bucket_id,name) values ('pickup-photos',$1)`, [`${j3.id}/customer/x.jpg`], /row-level security/);
(await as(U.cust2, `select count(*)::int n from storage.objects`)).rows[0].n === 0 ? ok('other customer cannot read photos') : bad('photo read leak');


// ---------------------------------------------------------------------------
// Production readiness
// ---------------------------------------------------------------------------
const one = async (sql, params) => (await as(null, sql, params)).rows[0];
const countOf = async (sql, params) => (await one(sql, params)).n;

console.log('\n# Push tokens');
const PT = 'ExponentPushToken[abcdefghij1234]';
await expectErr('invalid push token rejected', U.cust, `select register_push_token('not-a-token','ios')`, [], /Invalid push token/);
await expectOk('customer registers a device', U.cust, `select register_push_token($1,'ios','iPhone','1.0.0')`, [PT]);
await expectErr('tokens cannot be written directly', U.cust2, `insert into push_tokens (token,user_id,platform) values ('ExponentPushToken[zzzzzzzzzz]',$1,'ios')`, [U.cust2], /permission denied/);
(await as(U.cust2, 'select count(*)::int n from push_tokens')).rows[0].n === 0 ? ok('tokens are private to their owner') : bad('token leak');
await expectOk('same device used by another account', U.cust2, `select register_push_token($1,'android')`, [PT]);
(await one('select user_id from push_tokens where token=$1', [PT])).user_id === U.cust2 ? ok('token moves to the latest signed-in user') : bad('token not moved');
await expectOk('other user cannot unregister it', U.cust, 'select unregister_push_token($1)', [PT]);
(await countOf('select count(*)::int n from push_tokens where token=$1', [PT])) === 1 ? ok('unregister limited to own tokens') : bad('foreign unregister');
await expectOk('original user signs back in on the device', U.cust, `select register_push_token($1,'ios')`, [PT]);
await expectErr('clients cannot run the push worker', U.ops, 'select * from claim_push_batch(10)', [], /permission denied/);
await expectErr('clients cannot record receipts', U.cust, `select record_push_receipts('{}'::jsonb)`, [], /permission denied/);

console.log('\n# Notification events and push delivery');
await expectOk('collector online for new-job alerts', U.col, 'select set_availability(true)');
const pj = (await as(U.cust, `select * from create_pickup_request(gen_random_uuid(),'household','basic','kasoa','3 Hill Rd',null,null,null,null,null)`)).rows[0];
const recv = await one(`select push_status, category from notifications where job_id=$1 and title='Pickup request received'`, [pj.id]);
recv?.push_status === 'pending' && recv?.category === 'job' ? ok('customer gets "request received", queued for push') : bad(`request received ${JSON.stringify(recv)}`);
(await countOf(`select count(*)::int n from notifications where job_id=$1 and title='New pickup available' and user_id=$2`, [pj.id, U.col])) === 1
  ? ok('eligible online collector alerted to the new pickup') : bad('collector not alerted');
(await countOf(`select count(*)::int n from notifications where job_id=$1 and title='New pickup available' and not collector_can_operate(user_id)`, [pj.id])) === 0
  ? ok('collectors who cannot operate are not alerted') : bad('ineligible collector alerted');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and push_status='pending'`, [U.cust2])) === 0
  ? ok('users without a device are never queued for push') : bad('push queued without device');
const batch = (await as(null, 'select * from claim_push_batch(100)')).rows;
const mine = batch.find((b) => b.user_id === U.cust);
mine && mine.tokens.includes(PT) && mine.unread >= 1 ? ok('worker claims pending notifications with device tokens and badge count') : bad('claim batch');
(await countOf(`select count(*)::int n from notifications where push_status='sending'`)) === batch.length ? ok('claimed notifications marked sending') : bad('claim state');
(await as(null, 'select * from claim_push_batch(100)')).rows.length === 0 ? ok('claimed notifications are not handed out twice') : bad('double claim');
await as(null, 'select complete_push($1,$2::jsonb)', [mine.notification_id, JSON.stringify([{ token: PT, status: 'ok', id: 'ticket-1' }])]);
(await one('select push_status, pushed_at from notifications where id=$1', [mine.notification_id])).push_status === 'sent' ? ok('successful push recorded') : bad('not sent');
(await countOf(`select count(*)::int n from push_deliveries where ticket_id='ticket-1' and status='sent'`)) === 1 ? ok('delivery logged with ticket') : bad('delivery log');
const others = batch.filter((b) => b !== mine);
if (others[0]) {
  await as(null, 'select fail_push($1,$2)', [others[0].notification_id, 'network timeout']);
  const f = await one('select push_status, push_next_attempt_at > now() later from notifications where id=$1', [others[0].notification_id]);
  f.push_status === 'failed' && f.later ? ok('failed send scheduled for retry with backoff') : bad('retry state');
}
await as(null, `update push_deliveries set created_at = now() - interval '20 minutes' where ticket_id='ticket-1'`);
(await as(null, 'select * from push_receipts_due(100)')).rows.some((r) => r.ticket_id === 'ticket-1') ? ok('receipts checked after 15 minutes') : bad('receipt due');
await as(null, 'select record_push_receipts($1::jsonb)', [JSON.stringify({ 'ticket-1': { status: 'error', details: { error: 'DeviceNotRegistered' } } })]);
(await one('select disabled_at from push_tokens where token=$1', [PT])).disabled_at ? ok('uninstalled device token disabled from receipt') : bad('token not disabled');
await as(U.cust, `select * from create_pickup_request(gen_random_uuid(),'household','basic','kasoa','5 Hill Rd',null,null,null,null,null)`);
(await countOf(`select count(*)::int n from notifications where user_id=$1 and push_status='pending'`, [U.cust])) === 0 ? ok('disabled tokens receive nothing') : bad('push to disabled token');
await expectOk('device registers again after reinstall', U.cust, `select register_push_token($1,'ios')`, [PT]);
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Pickup needs attention'`, [U.ops])) >= 1 ? ok('dispatch alerted to reported problems') : bad('no problem alert');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='New collector registered'`, [U.ops])) >= 1 ? ok('dispatch alerted to new collector registrations') : bad('no registration alert');
await expectOk('customer opens a complaint', U.cust, `insert into support_tickets (user_id, category, message) values (auth.uid(),'complaint','Bins were left open after pickup')`);
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='New support request'`, [U.ops])) === 1 ? ok('dispatch alerted to complaints') : bad('no complaint alert');
const tk = await one(`select id from support_tickets where message like 'Bins were left%'`);
await as(U.ops, `select update_ticket_status($1,'in_progress')`, [tk.id]);
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Support request updated'`, [U.cust])) === 1 ? ok('customer told when a ticket changes') : bad('no ticket update');
await as(null, `update jobs set scheduled_for = now() + interval '40 minutes' where id=$1`, [pj.id]);
await expectErr('customers cannot trigger reminders', U.cust, 'select send_scheduled_pickup_reminders()', [], /Not allowed/);
(await one('select send_scheduled_pickup_reminders() n')).n >= 1 ? ok('scheduled pickup reminder sent') : bad('no reminder');
(await one('select send_scheduled_pickup_reminders() n')).n === 0 ? ok('reminder sent only once') : bad('reminder repeated');
(await countOf(`select count(*)::int n from notifications where job_id=$1 and title='Pickup coming up'`, [pj.id])) === 1 ? ok('customer reminded before scheduled pickup') : bad('customer not reminded');
await as(null, `update auth.users set encrypted_password = 'new-hash' where id=$1`, [U.cust]);
(await one(`select category from notifications where user_id=$1 and title='Password changed'`, [U.cust]))?.category === 'security' ? ok('security alert after password change') : bad('no password alert');
await expectErr('customer cannot send announcements', U.cust, `select send_announcement('Hello','Service update for everyone','all')`, [], /administrators/);
await as(null, `update profiles set notify_announcements = true where id=$1`, [U.cust]);
const an = (await expectOk('dispatch announces to customers', U.ops, `select * from send_announcement('New area','We now collect in Kasoa New Town','customer')`))?.rows[0];
(await countOf(`select count(*)::int n from notifications where dedupe_key=$1`, ['announcement:' + an?.id])) === an?.recipients && an?.recipients >= 1
  ? ok('announcement reaches opted-in customers only') : bad('announcement recipients');
(await countOf(`select count(*)::int n from notifications where dedupe_key=$1 and user_id=$2`, ['announcement:' + an?.id, U.cust2])) === 0 ? ok('opted-out users skipped for normal announcements') : bad('opt-out ignored');
const imp = (await as(U.ops, `select * from send_announcement('Holiday hours','No pickups on Friday, 1 May','all',true)`)).rows[0];
(await countOf(`select count(*)::int n from notifications where dedupe_key=$1 and user_id=$2`, ['announcement:' + imp.id, U.cust2])) === 1 ? ok('important announcements reach everyone') : bad('important announcement');
await expectOk('dispatch approves collector account', U.ops, `select set_collector_status($1,'approved')`, [U.col2]);
(await countOf(`select count(*)::int n from notifications where user_id=$1 and category='account'`, [U.col2])) >= 1 ? ok('collector told about account status changes') : bad('no account notice');

console.log('\n# Vehicle: reminders, document history, inspections');
const cv = await vehicleOf(U.col);
await as(null, `update vehicle_documents set expires_on = current_date + 10, expiry_notice_stage = 1 where vehicle_id=$1 and kind='insurance'`, [cv.id]);
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await one(`select expiry_notice_stage s from vehicle_documents where vehicle_id=$1 and kind='insurance'`, [cv.id])).s === 2 ? ok('14-day reminder sent') : bad('14-day reminder');
await as(null, `update vehicle_documents set expires_on = current_date + 5 where vehicle_id=$1 and kind='insurance'`, [cv.id]);
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await one(`select expiry_notice_stage s from vehicle_documents where vehicle_id=$1 and kind='insurance'`, [cv.id])).s === 3 ? ok('7-day reminder sent') : bad('7-day reminder');
await as(null, `update vehicle_documents set expires_on = current_date + 1 where vehicle_id=$1 and kind='insurance'`, [cv.id]);
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Vehicle document expires tomorrow'`, [U.col])) === 1 ? ok('1-day reminder sent') : bad('1-day reminder');
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Vehicle document expires tomorrow'`, [U.col])) === 1 ? ok('reminders never repeat a stage') : bad('stage repeated');
const oldPath = (await one(`select storage_path p from vehicle_documents where vehicle_id=$1 and kind='insurance'`, [cv.id])).p;
await uploadDoc(U.col, cv.id, 'insurance', inDays(300));
await expectOk('dispatch rejects a renewal', U.ops, `select review_document_renewal($1,'insurance',false,'The scan is blurred and unreadable')`, [cv.id]);
await uploadDoc(U.col, cv.id, 'insurance', inDays(365));
await expectOk('dispatch accepts the next renewal', U.ops, `select review_document_renewal($1,'insurance',true)`, [cv.id]);
const hist = (await as(U.col, 'select outcome, storage_path from vehicle_document_history where vehicle_id=$1 order by id', [cv.id])).rows;
hist.some((h) => h.outcome === 'renewal_rejected') && hist.some((h) => h.outcome === 'superseded' && h.storage_path === oldPath)
  ? ok('document history keeps rejected renewals and superseded documents') : bad(`history ${JSON.stringify(hist)}`);
(await as(U.col2, 'select count(*)::int n from vehicle_document_history where vehicle_id=$1', [cv.id])).rows[0].n === 0 ? ok('document history private to owner and dispatch') : bad('history leak');
await as(U.col, `delete from storage.objects where name=$1`, [oldPath]);
(await countOf(`select count(*)::int n from storage.objects where name=$1`, [oldPath])) === 1 ? ok('superseded document files cannot be deleted by the collector') : bad('history file deleted');

await expectErr('collector cannot book inspections', U.col, `select schedule_vehicle_inspection($1, now() + interval '1 day', 'Kasoa yard')`, [cv.id], /administrators/);
await expectErr('inspection cannot be booked in the past', U.ops, `select schedule_vehicle_inspection($1, now() - interval '1 hour', 'Kasoa yard')`, [cv.id], /future/);
const ap = (await expectOk('dispatch books a physical inspection', U.ops, `select * from schedule_vehicle_inspection($1, now() + interval '3 hours', 'Kasoa yard', 'Bring originals')`, [cv.id]))?.rows[0];
ap?.purpose === 'reinspection' ? ok('booking for an approved vehicle is a re-inspection') : bad('purpose');
(await as(U.col, 'select count(*)::int n from vehicle_inspection_appointments')).rows[0].n === 1 ? ok('rider sees their booking') : bad('rider cannot see booking');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Vehicle inspection booked'`, [U.col])) === 1 ? ok('rider notified of the booking') : bad('booking notice');
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Vehicle inspection coming up'`, [U.col])) === 1 ? ok('rider reminded of upcoming inspection') : bad('inspection reminder');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Vehicle inspection due'`, [U.ops])) === 1 ? ok('dispatch reminded of pending inspection') : bad('ops inspection reminder');
const pi = (await expectOk('dispatch records the physical re-inspection with next due date', U.ops,
  `select * from record_vehicle_inspection($1,'physical',$2::jsonb,'Kasoa yard','All good',null,$3::date)`, [cv.id, checklist(), inDays(180)]))?.rows[0];
(await one('select status, inspection_id from vehicle_inspection_appointments where id=$1', [ap?.id])).status === 'completed' ? ok('booking completed by the recorded inspection') : bad('booking not completed');
(await vehicleOf(U.col)).next_inspection_due ? ok('periodic re-inspection date stored') : bad('next due missing');
const ev = `inspections/${cv.id}/${pi?.id}/1.jpg`;
await expectErr('collector cannot upload inspection evidence', U.col, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [ev], /row-level security/);
await expectOk('dispatch uploads inspection evidence', U.ops, `insert into storage.objects (bucket_id,name) values ('vehicle-files',$1)`, [ev]);
await expectOk('dispatch attaches evidence', U.ops, `select add_inspection_evidence($1,$2,'image/jpeg','Rear seal')`, [pi?.id, ev]);
await expectErr('evidence path must match the inspection', U.ops, `select add_inspection_evidence($1,$2,'image/jpeg')`, [pi?.id, `inspections/${cv.id}/999/x.jpg`], /Invalid evidence path/);
(await as(U.col, 'select count(*)::int n from vehicle_inspection_evidence')).rows[0].n === 0 ? ok('inspection evidence internal to dispatch') : bad('evidence leak');
await expectOk('dispatch requires a re-inspection', U.ops, `select set_vehicle_reinspection($1, current_date + 3, 'Annual check')`, [cv.id]);
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await countOf(`select count(*)::int n from notifications where user_id=$1 and title='Vehicle re-inspection due soon'`, [U.col])) === 1 ? ok('re-inspection reminder sent') : bad('reinspection reminder');
await as(null, 'update vehicles set next_inspection_due = current_date - 1 where id=$1', [cv.id]);
await expectErr('overdue re-inspection blocks going online', U.col, 'select set_availability(true)', [], /re-inspection/);
await as(U.ops, 'select run_vehicle_compliance_checks()');
(await one('select is_available from collector_profiles where collector_id=$1', [U.col])).is_available === false ? ok('overdue re-inspection takes rider offline') : bad('still online');
await expectErr('failed re-inspection needs notes', U.ops, `select record_vehicle_inspection($1,'physical',$2::jsonb,'Kasoa yard')`, [cv.id, checklist({ mechanical_condition: false })], /notes/);
await expectOk('dispatch records a failed re-inspection', U.ops, `select record_vehicle_inspection($1,'physical',$2::jsonb,'Kasoa yard','Brakes worn out')`, [cv.id, checklist({ mechanical_condition: false })]);
(await vehicleOf(U.col)).status === 'suspended' ? ok('failed re-inspection suspends the vehicle') : bad('not suspended');
await expectErr('cannot reinstate without a passing inspection', U.ops, 'select reinstate_vehicle($1)', [cv.id], /passing inspection/);
await expectOk('dispatch records a passing inspection', U.ops, `select record_vehicle_inspection($1,'physical',$2::jsonb,'Kasoa yard','Brakes replaced')`, [cv.id, checklist()]);
await expectOk('dispatch reinstates', U.ops, 'select reinstate_vehicle($1)', [cv.id]);
await expectOk('rider back online', U.col, 'select set_availability(true)');

console.log('\n# Abuse limits, account deletion, monitoring');
const open2 = [];
for (let i = 0; i < 5; i++) {
  const r = await as(U.cust2, `select id from create_pickup_request(gen_random_uuid(),'household','basic','kasoa','Lot ${i}',null,null,null,null,null)`).catch(() => null);
  if (r) open2.push(r.rows[0].id);
}
await expectErr('sixth open pickup refused', U.cust2, `select create_pickup_request(gen_random_uuid(),'household','basic','kasoa','Lot 9',null,null,null,null,null)`, [], /5 open pickups/);
await expectErr('deletion blocked while pickups are open', U.cust2, `select delete_my_account('DELETE')`, [], /open pickups/);
for (const id of open2) await as(U.cust2, `select cancel_job($1,'Changed my mind')`, [id]);
await as(null, `update jobs set status='cancelled' where customer_id=$1 and status not in ('completed','cancelled')`, [U.cust2]);
await expectErr('deletion needs typed confirmation', U.cust2, `select delete_my_account('yes')`, [], /Type DELETE/);
await expectOk('customer deletes account', U.cust2, `select delete_my_account('DELETE')`);
const dp = await one('select full_name, phone, deleted_at from profiles where id=$1', [U.cust2]);
dp.full_name === 'Deleted user' && dp.phone === null && dp.deleted_at ? ok('profile anonymised') : bad('profile not anonymised');
const du = await one('select email, banned_until, encrypted_password from auth.users where id=$1', [U.cust2]);
du.email.startsWith('deleted-') && du.banned_until && du.encrypted_password === null ? ok('sign-in disabled and email released') : bad('auth not disabled');
(await countOf('select count(*)::int n from jobs where customer_id=$1', [U.cust2])) > 0 ? ok('pickup and payment history retained without personal details') : bad('records lost');
(await countOf('select count(*)::int n from push_tokens where user_id=$1', [U.cust2])) === 0 ? ok('devices removed') : bad('tokens kept');
await expectErr('deleted account cannot register devices', U.cust2, `select register_push_token('ExponentPushToken[deleted0000]','ios')`, [], /Sign in/);
await expectErr('administrators cannot self-delete', U.ops, `select delete_my_account('DELETE')`, [], /another administrator/);
await expectOk('collector deletes account', V.bike, `select delete_my_account('DELETE')`);
(await countOf('select count(*)::int n from vehicles where collector_id=$1', [V.bike])) === 0 ? ok('collector vehicle records removed') : bad('vehicle kept');
(await countOf(`select count(*)::int n from storage_purge_queue where path like $1`, [`${V.bike}/%`])) > 0 ? ok('vehicle files queued for deletion') : bad('files not queued');
await expectErr('purge queue not readable by clients', U.ops, 'select * from storage_purge_queue', [], /permission denied/);

await expectOk('app reports an error', U.cust, `select log_app_error('error','Failed for ama@example.com token eyJhbGciOiJ.eyJzdWIiOiIx.c2lnbmF0dXJl phone +233241234567','at Screen (app.js:1)','/customer','ios','1.0.0')`);
const lg = await one('select message from app_error_logs order by id desc limit 1');
!/example\.com|eyJ|233241234567/.test(lg.message) ? ok('error logs scrubbed of emails, tokens and phone numbers') : bad(`not scrubbed: ${lg.message}`);
for (let i = 0; i < 35; i++) await as(U.cust, `select log_app_error('error','loop ${i}')`);
(await countOf('select count(*)::int n from app_error_logs where user_id=$1', [U.cust])) === 30 ? ok('error logging rate-limited per user') : bad('no rate limit');
(await as(U.cust, 'select count(*)::int n from app_error_logs')).rows[0].n === 0 ? ok('error logs readable by dispatch only') : bad('log leak');
(await as(U.cust, 'select health() h')).rows[0].h.ok === true ? ok('health check responds') : bad('health');
await expectErr('customers cannot read ops health', U.cust, 'select ops_health()', [], /Not allowed/);
(await as(U.ops, 'select ops_health() h')).rows[0].h.push_devices >= 1 ? ok('ops health summary available') : bad('ops health');

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
