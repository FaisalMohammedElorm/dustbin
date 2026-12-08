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
create schema auth; create table auth.users (id uuid primary key);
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
const CHECK_ITEMS = ['good_condition', 'no_significant_damage', 'clean_and_hygienic', 'suitable_for_waste', 'leak_proof', 'roadworthy', 'regulatory_compliant'];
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

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
