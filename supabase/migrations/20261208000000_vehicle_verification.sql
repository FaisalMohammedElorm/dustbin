-- =============================================================================
-- DustBin Africa — remove customer pricing; mandatory collector vehicle verification
-- =============================================================================
-- Part 1  Pricing: customers no longer see or choose prices. Price configuration
--         stays in service_categories (hidden from app users) and every existing
--         financial record (jobs.final_amount_ghs, payments, payouts, historical
--         estimates) is preserved untouched.
-- Part 2  Vehicle verification: every collector ("rider") must submit vehicle
--         details, photos and documents; dispatch reviews, inspects and approves.
--         Only collectors with an approved account AND an approved, unexpired
--         vehicle can go online, see, claim, be assigned or start jobs. All checks
--         live in SECURITY DEFINER functions, so the API cannot be used to bypass them.
--
-- Additive only: no column or table is dropped, no existing row is deleted.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Part 1 — Pricing removal
-- -----------------------------------------------------------------------------

-- Price columns are configuration for the business, not for app users.
revoke select on public.service_categories from authenticated;
grant select (code, name, vehicle_label, description, best_for, features, allowed_vehicles, quote_only, locality_codes, is_active, sort_order)
  on public.service_categories to authenticated;

-- Seeded marketing copy that referred to price (only if still the seeded value).
update public.service_categories
   set features = array_remove(features, 'Affordable pricing')
 where code = 'basic';
update public.service_categories
   set description = 'Pickup for small to medium volumes'
 where code = 'basic' and description = 'Affordable pickup for small to medium volumes';

-- New requests carry no price estimate and no upfront payment choice. The
-- payment_method parameter is kept (defaulting to cash) for older app versions.
create or replace function public.create_pickup_request(
  p_client_request_id uuid,
  p_waste_category text,
  p_service_category text,
  p_locality_code text,
  p_address text,
  p_landmark text,
  p_latitude double precision,
  p_longitude double precision,
  p_notes text,
  p_scheduled_for timestamptz,
  p_payment_method public.payment_method default 'cash')
returns public.jobs
language plpgsql security definer set search_path = public
as $$
declare
  v_job public.jobs;
  v_service public.service_categories;
  v_settings public.platform_settings;
  v_id uuid := gen_random_uuid();
begin
  if public.current_app_role() is distinct from 'customer' then
    raise exception 'Only customers can request pickups';
  end if;

  -- Idempotency: a retried submission returns the original request.
  select * into v_job from public.jobs where customer_id = auth.uid() and client_request_id = p_client_request_id;
  if found then return v_job; end if;

  if not exists (select 1 from public.waste_categories where code = p_waste_category and is_active) then
    raise exception 'Unknown or inactive waste category';
  end if;
  if not exists (select 1 from public.localities where code = p_locality_code and is_active) then
    raise exception 'DustBin does not serve this area yet';
  end if;
  select * into v_service from public.service_categories where code = p_service_category and is_active;
  if not found then raise exception 'Unknown or inactive service'; end if;
  if v_service.locality_codes is not null and not (p_locality_code = any (v_service.locality_codes)) then
    raise exception '% is not available in this area yet', v_service.name;
  end if;

  select * into v_settings from public.platform_settings;
  if p_scheduled_for is not null then
    if not v_settings.scheduling_enabled then raise exception 'Scheduled pickups are not enabled'; end if;
    if p_scheduled_for < now() - interval '5 minutes' or p_scheduled_for > now() + interval '30 days' then
      raise exception 'Choose a pickup time within the next 30 days';
    end if;
  end if;
  if p_payment_method = 'card' then
    raise exception 'Card payments are not available yet';
  end if;

  -- quote_required still routes specialised (quote-only) services to dispatch;
  -- it is an operational flag, not a price shown to the customer.
  insert into public.jobs (
    id, reference, client_request_id, customer_id, waste_category, service_category, locality_code,
    address, landmark, latitude, longitude, notes, scheduled_for, quote_required, payment_method)
  values (
    v_id, 'DB-' || upper(substr(replace(v_id::text, '-', ''), 1, 6)), p_client_request_id, auth.uid(),
    p_waste_category, p_service_category, p_locality_code,
    trim(p_address), nullif(trim(p_landmark), ''), p_latitude, p_longitude, nullif(trim(p_notes), ''), p_scheduled_for,
    v_service.quote_only, coalesce(p_payment_method, 'cash'))
  returning * into v_job;

  perform public.log_job_event(v_job.id, 'pending', 'Pickup requested');
  return v_job;
end;
$$;

-- -----------------------------------------------------------------------------
-- Part 2 — Vehicle verification: types and tables
-- -----------------------------------------------------------------------------
create type public.vehicle_verification_status as enum (
  'not_submitted',          -- draft being filled in by the collector
  'pending_verification',   -- submitted, waiting for dispatch
  'under_review',           -- dispatch is reviewing / inspecting
  'info_required',          -- dispatch asked for more information or clearer photos
  'approved',
  'rejected',               -- not approved, or approval revoked (reason recorded)
  'suspended',
  'expired'                 -- a required document has expired
);
create type public.vehicle_photo_kind as enum (
  'front', 'rear', 'left_side', 'right_side', 'interior', 'waste_compartment', 'number_plate');
create type public.vehicle_document_kind as enum ('registration', 'insurance', 'roadworthiness');
create type public.inspection_method as enum ('remote', 'physical');

create table public.vehicles (
  id uuid primary key default gen_random_uuid(),
  collector_id uuid not null references public.profiles (id) on delete cascade,
  vehicle_type public.vehicle_type not null,
  make text check (char_length(make) between 1 and 60),
  model text check (char_length(model) between 1 and 60),
  registration_number text check (registration_number ~ '^[A-Z0-9][A-Z0-9 -]{1,19}$'),
  year_of_manufacture smallint check (year_of_manufacture between 1950 and 2100),
  colour text check (char_length(colour) between 2 and 40),
  status public.vehicle_verification_status not null default 'not_submitted',
  -- One current vehicle per collector; replaced vehicles stay as history.
  is_current boolean not null default true,
  physical_inspection_required boolean not null default false,
  -- Latest reason shown to the collector (info request, rejection, suspension).
  status_reason text check (char_length(status_reason) <= 500),
  submitted_at timestamptz,
  review_started_at timestamptz,
  decided_at timestamptz,
  approved_at timestamptz,
  reviewed_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index vehicles_one_current_idx on public.vehicles (collector_id) where is_current;
create index vehicles_status_idx on public.vehicles (status, submitted_at);
create index vehicles_collector_idx on public.vehicles (collector_id, created_at desc);

create table public.vehicle_photos (
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  kind public.vehicle_photo_kind not null,
  storage_path text not null unique,
  width int check (width > 0),
  height int check (height > 0),
  uploaded_at timestamptz not null default now(),
  primary key (vehicle_id, kind)
);

create table public.vehicle_documents (
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  kind public.vehicle_document_kind not null,
  storage_path text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg', 'application/pdf')),
  document_number text check (char_length(document_number) <= 60),
  expires_on date,
  uploaded_at timestamptz not null default now(),
  -- 0 = no reminder sent, 1 = 30-day reminder sent, 2 = 7-day reminder sent
  expiry_notice_stage smallint not null default 0,
  -- A renewal uploaded while the vehicle is approved/expired waits here for review,
  -- so a collector keeps working on the verified document until it expires.
  pending_storage_path text unique,
  pending_mime_type text check (pending_mime_type in ('image/jpeg', 'application/pdf')),
  pending_document_number text check (char_length(pending_document_number) <= 60),
  pending_expires_on date,
  pending_uploaded_at timestamptz,
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles (id) on delete set null,
  primary key (vehicle_id, kind)
);
create index vehicle_documents_expiry_idx on public.vehicle_documents (expires_on);

create table public.vehicle_inspections (
  id bigint generated always as identity primary key,
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  inspector_id uuid references public.profiles (id) on delete set null,
  method public.inspection_method not null,
  checklist jsonb not null,
  passed boolean not null,
  location text check (char_length(location) <= 200),
  notes text check (char_length(notes) <= 1000),
  inspected_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index vehicle_inspections_vehicle_idx on public.vehicle_inspections (vehicle_id, id desc);

-- Append-only audit trail of every verification action (collector and dispatch).
create table public.vehicle_verification_events (
  id bigint generated always as identity primary key,
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  collector_id uuid not null references public.profiles (id) on delete cascade,
  actor_id uuid references public.profiles (id) on delete set null,
  action text not null,
  from_status public.vehicle_verification_status,
  to_status public.vehicle_verification_status,
  reason text,
  created_at timestamptz not null default now()
);
create index vehicle_events_vehicle_idx on public.vehicle_verification_events (vehicle_id, id);

create or replace function public.prevent_audit_update()
returns trigger language plpgsql
as $$ begin raise exception 'The verification audit log cannot be changed'; end $$;
create trigger vehicle_events_immutable before update on public.vehicle_verification_events
  for each row execute function public.prevent_audit_update();

alter table public.notifications add column vehicle_id uuid references public.vehicles (id) on delete set null;

-- -----------------------------------------------------------------------------
-- Requirement rules (single source of truth, mirrored in src/domain/vehicle.ts)
-- -----------------------------------------------------------------------------
create or replace function public.vehicle_is_motorised(p_type public.vehicle_type)
returns boolean language sql immutable as $$ select p_type <> 'bicycle' $$;

create or replace function public.vehicle_required_photos(p_type public.vehicle_type)
returns public.vehicle_photo_kind[] language sql immutable
as $$
  select case when p_type = 'bicycle'
    then array['front', 'rear', 'left_side', 'right_side', 'waste_compartment']::public.vehicle_photo_kind[]
    else array['front', 'rear', 'left_side', 'right_side', 'interior', 'waste_compartment', 'number_plate']::public.vehicle_photo_kind[]
  end
$$;

-- Registration, insurance and roadworthiness apply to motorised vehicles.
create or replace function public.vehicle_required_documents(p_type public.vehicle_type)
returns public.vehicle_document_kind[] language sql immutable
as $$
  select case when p_type = 'bicycle' then '{}'::public.vehicle_document_kind[]
    else array['registration', 'insurance', 'roadworthiness']::public.vehicle_document_kind[] end
$$;

create or replace function public.vehicle_document_needs_expiry(p_kind public.vehicle_document_kind)
returns boolean language sql immutable as $$ select p_kind in ('insurance', 'roadworthiness') $$;

create or replace function public.vehicle_checklist_items()
returns text[] language sql immutable
as $$
  select array['good_condition', 'no_significant_damage', 'clean_and_hygienic', 'suitable_for_waste',
               'leak_proof', 'roadworthy', 'regulatory_compliant']
$$;

create or replace function public.vehicle_document_label(p_kind public.vehicle_document_kind)
returns text language sql immutable
as $$
  select case p_kind when 'registration' then 'vehicle registration document'
                     when 'insurance' then 'insurance certificate'
                     else 'roadworthiness certificate' end
$$;

-- Missing or invalid items preventing submission/approval, e.g. {make, photo:rear, expired:insurance}.
create or replace function public.vehicle_missing_requirements(p_vehicle_id uuid)
returns text[] language plpgsql stable security definer set search_path = public
as $$
declare
  v public.vehicles;
  missing text[] := '{}';
  k text;
begin
  select * into v from public.vehicles where id = p_vehicle_id;
  if not found then return array['vehicle']; end if;
  if auth.uid() is not null and v.collector_id <> auth.uid() and not public.is_ops() then
    raise exception 'Not allowed';
  end if;

  if v.make is null then missing := array_append(missing, 'make'); end if;
  if v.model is null then missing := array_append(missing, 'model'); end if;
  if v.year_of_manufacture is null then missing := array_append(missing, 'year_of_manufacture'); end if;
  if v.colour is null then missing := array_append(missing, 'colour'); end if;
  if public.vehicle_is_motorised(v.vehicle_type) and v.registration_number is null then
    missing := array_append(missing, 'registration_number');
  end if;

  foreach k in array public.vehicle_required_photos(v.vehicle_type)::text[] loop
    if not exists (select 1 from public.vehicle_photos p where p.vehicle_id = v.id and p.kind::text = k) then
      missing := array_append(missing, 'photo:' || k);
    end if;
  end loop;

  foreach k in array public.vehicle_required_documents(v.vehicle_type)::text[] loop
    if not exists (select 1 from public.vehicle_documents d where d.vehicle_id = v.id and d.kind::text = k) then
      missing := array_append(missing, 'document:' || k);
    elsif exists (select 1 from public.vehicle_documents d
                   where d.vehicle_id = v.id and d.kind::text = k and d.expires_on < current_date) then
      missing := array_append(missing, 'expired:' || k);
    end if;
  end loop;
  return missing;
end;
$$;

-- Why a collector may not operate right now (NULL = allowed). Used by every gate
-- so the app and the API give the same clear explanation.
create or replace function public.collector_block_reason(p_uid uuid)
returns text language plpgsql stable security definer set search_path = public
as $$
declare
  c public.collector_profiles;
  v public.vehicles;
begin
  if auth.uid() is not null and p_uid is distinct from auth.uid() and not public.is_ops() then
    raise exception 'Not allowed';
  end if;
  select * into c from public.collector_profiles where collector_id = p_uid;
  if not found then return 'Only verified collectors can do this'; end if;
  if c.status = 'suspended' then return 'Your collector account is suspended. Contact DustBin support.'; end if;

  select * into v from public.vehicles where collector_id = p_uid and is_current;
  if not found or v.status = 'not_submitted' then
    return 'Submit your vehicle for verification before you can go online or accept jobs.';
  end if;
  case v.status
    when 'pending_verification', 'under_review' then
      return 'Your vehicle is awaiting verification by DustBin. You can go online once it is approved.';
    when 'info_required' then
      return 'DustBin needs more information about your vehicle. Update your application to continue.';
    when 'rejected' then
      return 'Your vehicle was not approved. Review the reason in Vehicle verification and resubmit.';
    when 'suspended' then
      return 'Your vehicle verification is suspended. Contact DustBin support.';
    when 'expired' then
      return 'A vehicle document has expired. Upload a valid document in Vehicle verification to continue.';
    else null;
  end case;
  -- Expiry is enforced even before the daily compliance job marks the vehicle expired.
  if exists (select 1 from public.vehicle_documents d where d.vehicle_id = v.id and d.expires_on < current_date) then
    return 'A vehicle document has expired. Upload a valid document in Vehicle verification to continue.';
  end if;
  if c.status <> 'approved' then return 'Your collector account is awaiting verification by DustBin.'; end if;
  return null;
end;
$$;

create or replace function public.collector_can_operate(p_uid uuid)
returns boolean language sql stable security definer set search_path = public
as $$ select public.collector_block_reason(p_uid) is null $$;

-- Existing helper now also requires an approved vehicle. It already guards
-- drop-off creation (dropoffs_insert_collector policy).
create or replace function public.is_approved_collector()
returns boolean language sql stable security definer set search_path = public
as $$ select public.current_app_role() = 'collector' and public.collector_block_reason(auth.uid()) is null $$;

-- -----------------------------------------------------------------------------
-- Internal helpers (not callable by clients)
-- -----------------------------------------------------------------------------
create or replace function public.log_vehicle_event(
  p_vehicle_id uuid, p_action text,
  p_from public.vehicle_verification_status, p_to public.vehicle_verification_status, p_reason text)
returns void language sql security definer set search_path = public
as $$
  insert into public.vehicle_verification_events (vehicle_id, collector_id, actor_id, action, from_status, to_status, reason)
  select p_vehicle_id, v.collector_id, auth.uid(), p_action, p_from, p_to, p_reason
    from public.vehicles v where v.id = p_vehicle_id;
$$;

-- Notification bodies avoid personal details (they may be mirrored to push previews).
create or replace function public.notify_vehicle_owner(p_vehicle_id uuid, p_title text, p_body text)
returns void language sql security definer set search_path = public
as $$
  insert into public.notifications (user_id, vehicle_id, title, body)
  select v.collector_id, v.id, p_title, p_body from public.vehicles v where v.id = p_vehicle_id;
$$;

create or replace function public.notify_ops_vehicle(p_vehicle_id uuid, p_title text, p_body text)
returns void language sql security definer set search_path = public
as $$
  insert into public.notifications (user_id, vehicle_id, title, body)
  select p.id, p_vehicle_id, p_title, p_body from public.profiles p where p.role = 'ops';
$$;

-- Returns not-yet-started jobs of a collector who can no longer operate to the queue.
create or replace function public.release_collector_jobs(p_collector_id uuid, p_note text)
returns void language plpgsql security definer set search_path = public
as $$
declare r record;
begin
  for r in
    update public.jobs
       set status = 'pending', collector_id = null, assigned_at = null, accepted_at = null, updated_at = now()
     where collector_id = p_collector_id and status in ('assigned', 'accepted')
    returning id
  loop
    perform public.log_job_event(r.id, 'pending', p_note);
  end loop;
end;
$$;

create or replace function public.take_collector_offline(p_collector_id uuid, p_note text)
returns void language plpgsql security definer set search_path = public
as $$
begin
  update public.collector_profiles set is_available = false, updated_at = now() where collector_id = p_collector_id;
  perform public.release_collector_jobs(p_collector_id, p_note);
end;
$$;

create or replace function public.require_ops()
returns void language plpgsql stable security definer set search_path = public
as $$ begin if not public.is_ops() then raise exception 'Only DustBin administrators can review vehicles'; end if; end $$;

revoke all on function public.log_vehicle_event(uuid, text, public.vehicle_verification_status, public.vehicle_verification_status, text) from public, anon, authenticated;
revoke all on function public.notify_vehicle_owner(uuid, text, text) from public, anon, authenticated;
revoke all on function public.notify_ops_vehicle(uuid, text, text) from public, anon, authenticated;
revoke all on function public.release_collector_jobs(uuid, text) from public, anon, authenticated;
revoke all on function public.take_collector_offline(uuid, text) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Collector gates (replaces earlier definitions)
-- -----------------------------------------------------------------------------
create or replace function public.set_availability(p_available boolean)
returns public.collector_profiles
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.collector_profiles;
  v_reason text;
begin
  if public.current_app_role() is distinct from 'collector' then raise exception 'Collector profile not found'; end if;
  if p_available then
    v_reason := public.collector_block_reason(auth.uid());
    if v_reason is not null then raise exception '%', v_reason; end if;
  end if;
  update public.collector_profiles set is_available = p_available, updated_at = now()
   where collector_id = auth.uid()
  returning * into v_row;
  if v_row.collector_id is null then raise exception 'Collector profile not found'; end if;
  return v_row;
end;
$$;

drop function public.available_jobs();
-- Area-level open work for a collector who may operate. No price information.
create function public.available_jobs()
returns table (
  id uuid, reference text, waste_category text, service_category text, locality_code text,
  approx_latitude double precision, approx_longitude double precision,
  scheduled_for timestamptz, has_photos boolean, created_at timestamptz)
language sql stable security definer set search_path = public
as $$
  select j.id, j.reference, j.waste_category, j.service_category, j.locality_code,
         round(j.latitude::numeric, 2)::double precision, round(j.longitude::numeric, 2)::double precision,
         j.scheduled_for,
         exists (select 1 from public.pickup_photos p where p.job_id = j.id and p.kind = 'customer'),
         j.created_at
    from public.jobs j
    join public.service_categories s on s.code = j.service_category
    join public.collector_profiles c on c.collector_id = auth.uid()
   where public.is_approved_collector()
     and j.status = 'pending'
     and j.collector_id is null
     and c.is_available
     and c.vehicle_type = any (s.allowed_vehicles)
     and not s.quote_only
     and not exists (select 1 from public.job_declines d where d.job_id = j.id and d.collector_id = auth.uid())
   order by coalesce(j.scheduled_for, j.created_at)
   limit 50
$$;

create or replace function public.claim_job(p_job_id uuid)
returns public.jobs
language plpgsql security definer set search_path = public
as $$
declare v_job public.jobs;
begin
  if not public.is_approved_collector() then
    raise exception 'You are not eligible to accept this job. %', coalesce(public.collector_block_reason(auth.uid()), '');
  end if;
  if not exists (
    select 1 from public.collector_profiles c
      join public.jobs j on j.id = p_job_id
      join public.service_categories s on s.code = j.service_category
     where c.collector_id = auth.uid() and c.is_available
       and c.vehicle_type = any (s.allowed_vehicles) and not s.quote_only
  ) then
    raise exception 'You are not eligible to accept this job';
  end if;

  update public.jobs
     set collector_id = auth.uid(), status = 'accepted', accepted_at = now(), updated_at = now()
   where id = p_job_id and status = 'pending' and collector_id is null
  returning * into v_job;
  if v_job.id is null then raise exception 'This job has already been taken'; end if;

  perform public.log_job_event(p_job_id, 'accepted', 'Collector accepted the job');
  return v_job;
end;
$$;

create or replace function public.accept_assignment(p_job_id uuid)
returns public.jobs
language plpgsql security definer set search_path = public
as $$
declare v_job public.jobs;
begin
  if not public.is_approved_collector() then
    raise exception '%', coalesce(public.collector_block_reason(auth.uid()), 'You are not eligible to accept jobs');
  end if;
  update public.jobs set status = 'accepted', accepted_at = now(), updated_at = now()
   where id = p_job_id and status = 'assigned' and collector_id = auth.uid()
  returning * into v_job;
  if v_job.id is null then raise exception 'This assignment is no longer available'; end if;
  perform public.log_job_event(p_job_id, 'accepted', 'Collector accepted the job');
  return v_job;
end;
$$;

create or replace function public.assign_job(p_job_id uuid, p_collector_id uuid)
returns public.jobs
language plpgsql security definer set search_path = public
as $$
declare v_job public.jobs;
begin
  if not public.is_ops() then raise exception 'Only dispatch can assign jobs'; end if;
  if not public.collector_can_operate(p_collector_id) then
    raise exception 'This collector does not have an approved account and verified vehicle';
  end if;
  if not exists (
    select 1 from public.collector_profiles c
      join public.jobs j on j.id = p_job_id
      join public.service_categories s on s.code = j.service_category
     where c.collector_id = p_collector_id and c.vehicle_type = any (s.allowed_vehicles)
  ) then
    raise exception 'This collector is not verified for this service';
  end if;

  update public.jobs
     set collector_id = p_collector_id, status = 'assigned', assigned_at = now(),
         accepted_at = null, en_route_at = null, updated_at = now()
   where id = p_job_id and status in ('pending', 'assigned', 'accepted', 'failed')
  returning * into v_job;
  if v_job.id is null then raise exception 'Job cannot be assigned in its current state'; end if;

  delete from public.job_declines where job_id = p_job_id and collector_id = p_collector_id;
  perform public.log_job_event(p_job_id, 'assigned', 'Assigned by dispatch');
  return v_job;
end;
$$;

-- Starting a job (en route) requires an operating collector. Later steps of a job
-- already on the road may finish, so waste already loaded is never stranded.
create or replace function public.advance_job(
  p_job_id uuid, p_to public.job_status,
  p_lat double precision default null, p_lng double precision default null)
returns public.jobs
language plpgsql security definer set search_path = public
as $$
declare
  v_job public.jobs;
  v_from public.job_status;
  v_note text;
begin
  v_from := case p_to
    when 'en_route' then 'accepted'::public.job_status
    when 'arrived' then 'en_route'
    when 'collecting' then 'arrived'
    when 'completed' then 'collecting'
  end;
  if v_from is null then raise exception 'Unsupported transition'; end if;

  if p_to = 'en_route' and not public.is_approved_collector() then
    raise exception '%', coalesce(public.collector_block_reason(auth.uid()), 'You are not eligible to start this job');
  end if;
  if p_to = 'collecting' and (select require_before_photo from public.platform_settings)
     and not exists (select 1 from public.pickup_photos where job_id = p_job_id and kind = 'before') then
    raise exception 'Take a before-collection photo first';
  end if;
  if p_to = 'completed'
     and not exists (select 1 from public.pickup_photos where job_id = p_job_id and kind = 'after') then
    raise exception 'Take an after-collection photo first';
  end if;

  update public.jobs
     set status = p_to,
         en_route_at = case when p_to = 'en_route' then now() else en_route_at end,
         arrived_at = case when p_to = 'arrived' then now() else arrived_at end,
         collecting_at = case when p_to = 'collecting' then now() else collecting_at end,
         completed_at = case when p_to = 'completed' then now() else completed_at end,
         updated_at = now()
   where id = p_job_id and status = v_from and collector_id = auth.uid()
  returning * into v_job;
  if v_job.id is null then raise exception 'This step is not available for the job right now'; end if;

  v_note := case p_to
    when 'en_route' then 'Collector is on the way'
    when 'arrived' then 'Collector arrived at pickup'
    when 'collecting' then 'Collection started'
    when 'completed' then 'Waste collected'
  end;
  perform public.log_job_event(p_job_id, p_to, v_note, p_lat, p_lng);
  return v_job;
end;
$$;

-- Account suspension also releases not-yet-started work.
create or replace function public.set_collector_status(p_collector_id uuid, p_status public.collector_status)
returns public.collector_profiles
language plpgsql security definer set search_path = public
as $$
declare v_row public.collector_profiles;
begin
  if not public.is_ops() then raise exception 'Only dispatch can verify collectors'; end if;
  update public.collector_profiles
     set status = p_status,
         verified_at = case when p_status = 'approved' then now() else verified_at end,
         is_available = case when p_status = 'approved' then is_available else false end,
         updated_at = now()
   where collector_id = p_collector_id
  returning * into v_row;
  if v_row.collector_id is null then raise exception 'Collector not found'; end if;
  if p_status = 'suspended' then
    perform public.release_collector_jobs(p_collector_id, 'Collector unavailable; returned to queue');
  end if;
  return v_row;
end;
$$;

-- Registration now also opens the collector's vehicle application.
create or replace function public.register_profile(
  p_role public.app_role,
  p_full_name text,
  p_phone text,
  p_organization_name text default null,
  p_vehicle_type public.vehicle_type default null,
  p_vehicle_plate text default null,
  p_service_area text default null)
returns public.profiles
language plpgsql security definer set search_path = public
as $$
declare
  v_profile public.profiles;
  v_plate text := nullif(upper(regexp_replace(trim(coalesce(p_vehicle_plate, '')), '\s+', ' ', 'g')), '');
  v_vehicle_id uuid;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if p_role not in ('customer', 'collector', 'partner') then
    raise exception 'This account type cannot be self-registered';
  end if;
  if p_role = 'collector' and p_vehicle_type is null then
    raise exception 'Collectors must provide a vehicle type';
  end if;
  if p_role = 'partner' and coalesce(trim(p_organization_name), '') = '' then
    raise exception 'Recycling partners must provide a business name';
  end if;

  insert into public.profiles (id, role, full_name, phone, organization_name)
  values (auth.uid(), p_role, trim(p_full_name), p_phone, nullif(trim(p_organization_name), ''))
  returning * into v_profile;

  if p_role = 'collector' then
    insert into public.collector_profiles (collector_id, vehicle_type, vehicle_plate, service_area)
    values (auth.uid(), p_vehicle_type, v_plate, nullif(trim(p_service_area), ''));
    insert into public.vehicles (collector_id, vehicle_type, registration_number)
    values (auth.uid(), p_vehicle_type, case when v_plate ~ '^[A-Z0-9][A-Z0-9 -]{1,19}$' then v_plate end)
    returning id into v_vehicle_id;
    perform public.log_vehicle_event(v_vehicle_id, 'created', null, 'not_submitted', 'Application opened at registration');
  end if;
  return v_profile;
end;
$$;

-- Vehicle changes now go through verification; only the service area is edited here.
create or replace function public.update_collector_details(
  p_vehicle_type public.vehicle_type, p_vehicle_plate text, p_service_area text)
returns public.collector_profiles
language plpgsql security definer set search_path = public
as $$
declare v_row public.collector_profiles;
begin
  select * into v_row from public.collector_profiles where collector_id = auth.uid();
  if not found then raise exception 'Collector profile not found'; end if;
  if p_vehicle_type is distinct from v_row.vehicle_type
     or nullif(upper(trim(p_vehicle_plate)), '') is distinct from v_row.vehicle_plate then
    raise exception 'To change your vehicle, start a new application in Vehicle verification';
  end if;
  return public.update_service_area(p_service_area);
end;
$$;

create or replace function public.update_service_area(p_service_area text)
returns public.collector_profiles
language plpgsql security definer set search_path = public
as $$
declare v_row public.collector_profiles;
begin
  if char_length(trim(coalesce(p_service_area, ''))) > 120 then raise exception 'Service area is too long'; end if;
  update public.collector_profiles
     set service_area = nullif(trim(p_service_area), ''), updated_at = now()
   where collector_id = auth.uid()
  returning * into v_row;
  if v_row.collector_id is null then raise exception 'Collector profile not found'; end if;
  return v_row;
end;
$$;

-- -----------------------------------------------------------------------------
-- Collector: application workflow
-- -----------------------------------------------------------------------------

-- Starts a new application. If the current vehicle is a blank draft it is reused;
-- otherwise the current vehicle is retired (kept as history) and the collector
-- goes offline until the new vehicle is approved.
create or replace function public.start_vehicle_application(p_vehicle_type public.vehicle_type)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v_old public.vehicles;
  v_new public.vehicles;
begin
  if public.current_app_role() is distinct from 'collector' then raise exception 'Only collectors can register vehicles'; end if;
  if p_vehicle_type is null then raise exception 'Choose your vehicle type'; end if;

  select * into v_old from public.vehicles where collector_id = auth.uid() and is_current for update;
  if found and v_old.status = 'not_submitted' then
    update public.vehicles set vehicle_type = p_vehicle_type, updated_at = now() where id = v_old.id returning * into v_new;
    return v_new;
  end if;
  if found then
    update public.vehicles set is_current = false, updated_at = now() where id = v_old.id;
    perform public.log_vehicle_event(v_old.id, 'replaced', v_old.status, v_old.status, 'Collector started a new vehicle application');
    perform public.take_collector_offline(auth.uid(), 'Collector changed vehicle; returned to queue');
  end if;

  insert into public.vehicles (collector_id, vehicle_type) values (auth.uid(), p_vehicle_type) returning * into v_new;
  perform public.log_vehicle_event(v_new.id, 'created', null, 'not_submitted', null);
  return v_new;
end;
$$;

create or replace function public.save_vehicle_details(
  p_vehicle_id uuid,
  p_vehicle_type public.vehicle_type,
  p_make text,
  p_model text,
  p_registration_number text,
  p_year_of_manufacture int,
  p_colour text)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_reg text := nullif(upper(regexp_replace(trim(coalesce(p_registration_number, '')), '\s+', ' ', 'g')), '');
begin
  select * into v from public.vehicles where id = p_vehicle_id and collector_id = auth.uid() and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status not in ('not_submitted', 'info_required', 'rejected') then
    raise exception 'Vehicle details cannot be changed while DustBin is reviewing them';
  end if;
  if char_length(trim(coalesce(p_make, ''))) not between 1 and 60 then raise exception 'Enter the vehicle make'; end if;
  if char_length(trim(coalesce(p_model, ''))) not between 1 and 60 then raise exception 'Enter the vehicle model'; end if;
  if char_length(trim(coalesce(p_colour, ''))) not between 2 and 40 then raise exception 'Enter the vehicle colour'; end if;
  if p_year_of_manufacture is null
     or p_year_of_manufacture not between 1950 and extract(year from now())::int + 1 then
    raise exception 'Enter a valid year of manufacture';
  end if;
  if public.vehicle_is_motorised(p_vehicle_type) and v_reg is null then
    raise exception 'Enter the vehicle registration number';
  end if;
  if v_reg is not null and v_reg !~ '^[A-Z0-9][A-Z0-9 -]{1,19}$' then
    raise exception 'Registration number may only contain letters, numbers, spaces and hyphens';
  end if;

  update public.vehicles
     set vehicle_type = p_vehicle_type, make = trim(p_make), model = trim(p_model), registration_number = v_reg,
         year_of_manufacture = p_year_of_manufacture, colour = trim(p_colour), updated_at = now()
   where id = v.id
  returning * into v;
  return v;
end;
$$;

-- Registers an uploaded photo (path <collector>/<vehicle>/photos/<kind>/<file>);
-- replacing a photo overwrites the row for that kind.
create or replace function public.register_vehicle_photo(
  p_vehicle_id uuid, p_kind public.vehicle_photo_kind, p_storage_path text, p_width int, p_height int)
returns public.vehicle_photos
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_row public.vehicle_photos;
begin
  select * into v from public.vehicles where id = p_vehicle_id and collector_id = auth.uid() and is_current;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status not in ('not_submitted', 'info_required', 'rejected') then
    raise exception 'Photos cannot be changed while DustBin is reviewing your vehicle';
  end if;
  if split_part(p_storage_path, '/', 1) <> auth.uid()::text or split_part(p_storage_path, '/', 2) <> v.id::text
     or split_part(p_storage_path, '/', 3) <> 'photos' or split_part(p_storage_path, '/', 4) <> p_kind::text
     or split_part(p_storage_path, '/', 5) = '' then
    raise exception 'Invalid photo path';
  end if;
  if coalesce(least(p_width, p_height), 0) < 480 then
    raise exception 'This photo is too small to review. Use a clear photo at least 480 pixels on each side';
  end if;

  insert into public.vehicle_photos (vehicle_id, kind, storage_path, width, height)
  values (v.id, p_kind, p_storage_path, p_width, p_height)
  on conflict (vehicle_id, kind) do update
     set storage_path = excluded.storage_path, width = excluded.width, height = excluded.height, uploaded_at = now()
  returning * into v_row;
  update public.vehicles set updated_at = now() where id = v.id;
  return v_row;
end;
$$;

-- Registers an uploaded document. While an application is editable the document
-- is replaced directly; for an approved or expired vehicle it is stored as a
-- renewal awaiting dispatch review.
create or replace function public.register_vehicle_document(
  p_vehicle_id uuid, p_kind public.vehicle_document_kind, p_storage_path text, p_mime_type text,
  p_document_number text, p_expires_on date)
returns public.vehicle_documents
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_row public.vehicle_documents;
  v_number text := nullif(trim(coalesce(p_document_number, '')), '');
begin
  select * into v from public.vehicles where id = p_vehicle_id and collector_id = auth.uid() and is_current;
  if not found then raise exception 'Vehicle not found'; end if;
  if split_part(p_storage_path, '/', 1) <> auth.uid()::text or split_part(p_storage_path, '/', 2) <> v.id::text
     or split_part(p_storage_path, '/', 3) <> 'documents' or split_part(p_storage_path, '/', 4) <> p_kind::text
     or split_part(p_storage_path, '/', 5) = '' then
    raise exception 'Invalid document path';
  end if;
  if p_mime_type not in ('image/jpeg', 'application/pdf') then raise exception 'Upload a photo or a PDF of the document'; end if;
  if char_length(v_number) > 60 then raise exception 'Document number is too long'; end if;
  if public.vehicle_document_needs_expiry(p_kind) and p_expires_on is null then
    raise exception 'Enter the expiry date shown on the %', public.vehicle_document_label(p_kind);
  end if;
  if p_expires_on is not null and p_expires_on <= current_date then
    raise exception 'This % has expired. Upload a valid, current document', public.vehicle_document_label(p_kind);
  end if;
  if p_expires_on is not null and p_expires_on > current_date + interval '10 years' then
    raise exception 'Check the expiry date';
  end if;

  if v.status in ('not_submitted', 'info_required', 'rejected') then
    insert into public.vehicle_documents (vehicle_id, kind, storage_path, mime_type, document_number, expires_on)
    values (v.id, p_kind, p_storage_path, p_mime_type, v_number, p_expires_on)
    on conflict (vehicle_id, kind) do update
       set storage_path = excluded.storage_path, mime_type = excluded.mime_type,
           document_number = excluded.document_number, expires_on = excluded.expires_on,
           uploaded_at = now(), expiry_notice_stage = 0,
           pending_storage_path = null, pending_mime_type = null, pending_document_number = null,
           pending_expires_on = null, pending_uploaded_at = null, reviewed_at = null, reviewed_by = null
    returning * into v_row;
    update public.vehicles set updated_at = now() where id = v.id;
    return v_row;
  end if;

  if v.status in ('approved', 'expired') then
    update public.vehicle_documents
       set pending_storage_path = p_storage_path, pending_mime_type = p_mime_type,
           pending_document_number = v_number, pending_expires_on = p_expires_on, pending_uploaded_at = now()
     where vehicle_id = v.id and kind = p_kind
    returning * into v_row;
    if v_row.vehicle_id is null then raise exception 'Contact DustBin support to add this document'; end if;
    perform public.log_vehicle_event(v.id, 'renewal_submitted', v.status, v.status, public.vehicle_document_label(p_kind));
    perform public.notify_vehicle_owner(v.id, 'Document renewal received',
      'We received your renewed ' || public.vehicle_document_label(p_kind) || '. DustBin will review it shortly.');
    perform public.notify_ops_vehicle(v.id, 'Document renewal to review',
      'A collector uploaded a renewed ' || public.vehicle_document_label(p_kind) || '.');
    return v_row;
  end if;

  raise exception 'Documents cannot be changed while DustBin is reviewing your vehicle';
end;
$$;

create or replace function public.submit_vehicle_application(p_vehicle_id uuid)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_from public.vehicle_verification_status;
  v_missing text[];
begin
  select * into v from public.vehicles where id = p_vehicle_id and collector_id = auth.uid() and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status not in ('not_submitted', 'info_required', 'rejected') then
    raise exception 'This application has already been submitted';
  end if;
  v_missing := public.vehicle_missing_requirements(v.id);
  if cardinality(v_missing) > 0 then
    raise exception 'Your application is incomplete: %', array_to_string(v_missing, ', ');
  end if;
  if v.registration_number is not null and exists (
    select 1 from public.vehicles o
     where o.is_current and o.collector_id <> v.collector_id and o.registration_number = v.registration_number
       and o.status not in ('not_submitted', 'rejected')
  ) then
    raise exception 'This registration number is already registered to another collector. Contact DustBin support if this is your vehicle.';
  end if;

  v_from := v.status;
  update public.vehicles
     set status = 'pending_verification', submitted_at = now(), status_reason = null,
         review_started_at = null, decided_at = null, reviewed_by = null,
         -- Trucks are inspected in person by default; dispatch can change this.
         physical_inspection_required = physical_inspection_required or vehicle_type in ('medium_truck', 'large_truck'),
         updated_at = now()
   where id = v.id
  returning * into v;

  perform public.log_vehicle_event(v.id, case when v_from = 'not_submitted' then 'submitted' else 'resubmitted' end,
                                   v_from, 'pending_verification', null);
  perform public.notify_vehicle_owner(v.id, 'Vehicle submitted for verification',
    'We received your vehicle details. We will let you know as soon as DustBin has reviewed them.');
  perform public.notify_ops_vehicle(v.id, 'Vehicle awaiting verification', 'A collector submitted a vehicle for verification.');
  return v;
end;
$$;

-- -----------------------------------------------------------------------------
-- Dispatch: review workflow (every decision is written to the audit log)
-- -----------------------------------------------------------------------------
create or replace function public.start_vehicle_review(p_vehicle_id uuid)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare v public.vehicles;
begin
  perform public.require_ops();
  update public.vehicles
     set status = 'under_review', review_started_at = now(), reviewed_by = auth.uid(), updated_at = now()
   where id = p_vehicle_id and status = 'pending_verification' and is_current
  returning * into v;
  if v.id is null then raise exception 'This application is not awaiting review'; end if;
  perform public.log_vehicle_event(v.id, 'review_started', 'pending_verification', 'under_review', null);
  perform public.notify_vehicle_owner(v.id, 'Vehicle under review', 'DustBin has started reviewing your vehicle.');
  return v;
end;
$$;

create or replace function public.request_vehicle_info(p_vehicle_id uuid, p_reason text)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_from public.vehicle_verification_status;
begin
  perform public.require_ops();
  if char_length(trim(coalesce(p_reason, ''))) < 10 then raise exception 'Explain what the collector needs to provide'; end if;
  select status into v_from from public.vehicles where id = p_vehicle_id;
  update public.vehicles
     set status = 'info_required', status_reason = left(trim(p_reason), 500), reviewed_by = auth.uid(), updated_at = now()
   where id = p_vehicle_id and status in ('pending_verification', 'under_review') and is_current
  returning * into v;
  if v.id is null then raise exception 'More information can only be requested for an application being reviewed'; end if;
  perform public.log_vehicle_event(v.id, 'info_requested', v_from, 'info_required', v.status_reason);
  perform public.notify_vehicle_owner(v.id, 'More information needed',
    'DustBin needs more from you to verify your vehicle: ' || left(v.status_reason, 200));
  return v;
end;
$$;

create or replace function public.set_vehicle_physical_inspection(p_vehicle_id uuid, p_required boolean)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare v public.vehicles;
begin
  perform public.require_ops();
  update public.vehicles set physical_inspection_required = p_required, updated_at = now()
   where id = p_vehicle_id and status in ('pending_verification', 'under_review', 'info_required') and is_current
  returning * into v;
  if v.id is null then raise exception 'This application is not being reviewed'; end if;
  perform public.log_vehicle_event(v.id, case when p_required then 'physical_inspection_required' else 'physical_inspection_waived' end,
                                   v.status, v.status, null);
  return v;
end;
$$;

-- Records a remote (photos/documents) or physical inspection against the
-- mandatory checklist. Every item must be answered; passed = every item true.
create or replace function public.record_vehicle_inspection(
  p_vehicle_id uuid, p_method public.inspection_method, p_checklist jsonb,
  p_location text default null, p_notes text default null, p_inspected_at timestamptz default null)
returns public.vehicle_inspections
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_row public.vehicle_inspections;
  v_items text[] := public.vehicle_checklist_items();
  v_passed boolean;
  k text;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status not in ('pending_verification', 'under_review') then
    raise exception 'Inspections are recorded while an application is under review';
  end if;
  if p_checklist is null or jsonb_typeof(p_checklist) <> 'object'
     or (select count(*) from jsonb_object_keys(p_checklist)) <> cardinality(v_items) then
    raise exception 'Complete every item on the inspection checklist';
  end if;
  foreach k in array v_items loop
    if not (p_checklist ? k) or jsonb_typeof(p_checklist -> k) <> 'boolean' then
      raise exception 'Complete every item on the inspection checklist';
    end if;
  end loop;
  if p_method = 'physical' and char_length(trim(coalesce(p_location, ''))) < 2 then
    raise exception 'Enter where the physical inspection took place';
  end if;
  if p_inspected_at is not null and p_inspected_at > now() + interval '5 minutes' then
    raise exception 'Inspection time cannot be in the future';
  end if;
  v_passed := not exists (select 1 from unnest(v_items) i where (p_checklist ->> i)::boolean is not true);

  if v.status = 'pending_verification' then
    update public.vehicles set status = 'under_review', review_started_at = now(), reviewed_by = auth.uid(), updated_at = now()
     where id = v.id;
    perform public.log_vehicle_event(v.id, 'review_started', 'pending_verification', 'under_review', null);
    perform public.notify_vehicle_owner(v.id, 'Vehicle under review', 'DustBin has started reviewing your vehicle.');
  end if;

  insert into public.vehicle_inspections (vehicle_id, inspector_id, method, checklist, passed, location, notes, inspected_at)
  values (v.id, auth.uid(), p_method, p_checklist, v_passed, nullif(left(trim(p_location), 200), ''),
          nullif(left(trim(p_notes), 1000), ''), coalesce(p_inspected_at, now()))
  returning * into v_row;
  perform public.log_vehicle_event(v.id, p_method || '_inspection_' || case when v_passed then 'passed' else 'failed' end,
                                   'under_review', 'under_review', v_row.notes);
  return v_row;
end;
$$;

create or replace function public.approve_vehicle(p_vehicle_id uuid, p_note text default null)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_missing text[];
  v_latest public.vehicle_inspections;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status <> 'under_review' then raise exception 'Start the review before approving this vehicle'; end if;

  v_missing := public.vehicle_missing_requirements(v.id);
  if cardinality(v_missing) > 0 then
    raise exception 'Cannot approve: missing or expired items (%)', array_to_string(v_missing, ', ');
  end if;
  select * into v_latest from public.vehicle_inspections
   where vehicle_id = v.id and created_at >= v.submitted_at order by id desc limit 1;
  if not found then raise exception 'Complete the inspection checklist before approving'; end if;
  if not v_latest.passed then
    raise exception 'The latest inspection did not pass every check. A vehicle that does not meet the standard cannot be approved.';
  end if;
  if v.physical_inspection_required and not exists (
    select 1 from public.vehicle_inspections
     where vehicle_id = v.id and method = 'physical' and passed and created_at >= v.submitted_at
  ) then
    raise exception 'This vehicle needs a passed physical inspection before it can be approved';
  end if;

  update public.vehicles
     set status = 'approved', approved_at = now(), decided_at = now(), reviewed_by = auth.uid(),
         status_reason = null, updated_at = now()
   where id = v.id
  returning * into v;
  -- The approved vehicle defines which services the collector can take.
  update public.collector_profiles
     set vehicle_type = v.vehicle_type,
         vehicle_plate = v.registration_number,
         status = case when status = 'pending_verification' then 'approved'::public.collector_status else status end,
         verified_at = case when status = 'pending_verification' then now() else verified_at end,
         updated_at = now()
   where collector_id = v.collector_id;

  perform public.log_vehicle_event(v.id, 'approved', 'under_review', 'approved', nullif(left(trim(p_note), 500), ''));
  perform public.notify_vehicle_owner(v.id, 'Vehicle approved',
    'Your vehicle has been verified. You can now go online and accept pickups.');
  return v;
end;
$$;

create or replace function public.reject_vehicle(p_vehicle_id uuid, p_reason text)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_from public.vehicle_verification_status;
begin
  perform public.require_ops();
  if char_length(trim(coalesce(p_reason, ''))) < 10 then raise exception 'Give the collector a specific reason for the rejection'; end if;
  select status into v_from from public.vehicles where id = p_vehicle_id;
  update public.vehicles
     set status = 'rejected', status_reason = left(trim(p_reason), 500), decided_at = now(), reviewed_by = auth.uid(), updated_at = now()
   where id = p_vehicle_id and status in ('pending_verification', 'under_review', 'info_required') and is_current
  returning * into v;
  if v.id is null then raise exception 'Only an application being reviewed can be rejected'; end if;
  perform public.log_vehicle_event(v.id, 'rejected', v_from, 'rejected', v.status_reason);
  perform public.notify_vehicle_owner(v.id, 'Vehicle not approved', 'Your vehicle was not approved: ' || left(v.status_reason, 200));
  return v;
end;
$$;

create or replace function public.suspend_vehicle(p_vehicle_id uuid, p_reason text)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_from public.vehicle_verification_status;
begin
  perform public.require_ops();
  if char_length(trim(coalesce(p_reason, ''))) < 10 then raise exception 'Give a specific reason for the suspension'; end if;
  select status into v_from from public.vehicles where id = p_vehicle_id;
  update public.vehicles
     set status = 'suspended', status_reason = left(trim(p_reason), 500), decided_at = now(), reviewed_by = auth.uid(), updated_at = now()
   where id = p_vehicle_id and status in ('approved', 'expired') and is_current
  returning * into v;
  if v.id is null then raise exception 'Only an approved vehicle can be suspended'; end if;
  perform public.take_collector_offline(v.collector_id, 'Collector''s vehicle suspended; returned to queue');
  perform public.log_vehicle_event(v.id, 'suspended', v_from, 'suspended', v.status_reason);
  perform public.notify_vehicle_owner(v.id, 'Vehicle verification suspended',
    'Your vehicle verification is suspended: ' || left(v.status_reason, 200));
  return v;
end;
$$;

create or replace function public.reinstate_vehicle(p_vehicle_id uuid, p_note text default null)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_missing text[];
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found or v.status <> 'suspended' then raise exception 'Only a suspended vehicle can be reinstated'; end if;
  v_missing := public.vehicle_missing_requirements(v.id);
  if cardinality(v_missing) > 0 then
    raise exception 'Cannot reinstate: missing or expired items (%)', array_to_string(v_missing, ', ');
  end if;
  update public.vehicles set status = 'approved', status_reason = null, decided_at = now(), reviewed_by = auth.uid(), updated_at = now()
   where id = v.id returning * into v;
  perform public.log_vehicle_event(v.id, 'reinstated', 'suspended', 'approved', nullif(left(trim(p_note), 500), ''));
  perform public.notify_vehicle_owner(v.id, 'Vehicle reinstated', 'Your vehicle verification has been reinstated. You can go online again.');
  return v;
end;
$$;

-- Revoking ends an approval permanently; the collector must apply again.
create or replace function public.revoke_vehicle(p_vehicle_id uuid, p_reason text)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_from public.vehicle_verification_status;
begin
  perform public.require_ops();
  if char_length(trim(coalesce(p_reason, ''))) < 10 then raise exception 'Give a specific reason for revoking the approval'; end if;
  select status into v_from from public.vehicles where id = p_vehicle_id;
  update public.vehicles
     set status = 'rejected', status_reason = left(trim(p_reason), 500), decided_at = now(), reviewed_by = auth.uid(), updated_at = now()
   where id = p_vehicle_id and status in ('approved', 'suspended', 'expired') and is_current
  returning * into v;
  if v.id is null then raise exception 'Only an approved, suspended or expired vehicle can be revoked'; end if;
  perform public.take_collector_offline(v.collector_id, 'Collector''s vehicle approval revoked; returned to queue');
  perform public.log_vehicle_event(v.id, 'revoked', v_from, 'rejected', v.status_reason);
  perform public.notify_vehicle_owner(v.id, 'Vehicle approval revoked',
    'Your vehicle approval was revoked: ' || left(v.status_reason, 200));
  return v;
end;
$$;

create or replace function public.review_document_renewal(
  p_vehicle_id uuid, p_kind public.vehicle_document_kind, p_accept boolean, p_reason text default null)
returns public.vehicle_documents
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  d public.vehicle_documents;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  select * into d from public.vehicle_documents where vehicle_id = v.id and kind = p_kind for update;
  if not found or d.pending_storage_path is null then raise exception 'No renewal is awaiting review for this document'; end if;

  if p_accept then
    if d.pending_expires_on is not null and d.pending_expires_on < current_date then
      raise exception 'The renewed document has already expired';
    end if;
    update public.vehicle_documents
       set storage_path = d.pending_storage_path, mime_type = d.pending_mime_type,
           document_number = d.pending_document_number, expires_on = d.pending_expires_on,
           uploaded_at = d.pending_uploaded_at, expiry_notice_stage = 0,
           pending_storage_path = null, pending_mime_type = null, pending_document_number = null,
           pending_expires_on = null, pending_uploaded_at = null, reviewed_at = now(), reviewed_by = auth.uid()
     where vehicle_id = v.id and kind = p_kind
    returning * into d;
    perform public.log_vehicle_event(v.id, 'renewal_accepted', v.status, v.status, public.vehicle_document_label(p_kind));
    perform public.notify_vehicle_owner(v.id, 'Document renewal accepted',
      'Your renewed ' || public.vehicle_document_label(p_kind) || ' has been accepted.');
    -- An expired vehicle returns to service once every document is valid again.
    if v.status = 'expired' and cardinality(public.vehicle_missing_requirements(v.id)) = 0 then
      update public.vehicles set status = 'approved', status_reason = null, updated_at = now() where id = v.id;
      perform public.log_vehicle_event(v.id, 'reinstated', 'expired', 'approved', 'All documents valid');
      perform public.notify_vehicle_owner(v.id, 'Vehicle verification restored', 'All your vehicle documents are valid. You can go online again.');
    end if;
  else
    if char_length(trim(coalesce(p_reason, ''))) < 10 then raise exception 'Give the collector a specific reason'; end if;
    update public.vehicle_documents
       set pending_storage_path = null, pending_mime_type = null, pending_document_number = null,
           pending_expires_on = null, pending_uploaded_at = null, reviewed_at = now(), reviewed_by = auth.uid()
     where vehicle_id = v.id and kind = p_kind
    returning * into d;
    perform public.log_vehicle_event(v.id, 'renewal_rejected', v.status, v.status,
                                     public.vehicle_document_label(p_kind) || ': ' || left(trim(p_reason), 400));
    perform public.notify_vehicle_owner(v.id, 'Document renewal not accepted',
      'Your renewed ' || public.vehicle_document_label(p_kind) || ' was not accepted: ' || left(trim(p_reason), 200));
  end if;
  return d;
end;
$$;

-- Marks vehicles with expired documents as expired (offline, jobs released) and
-- sends 30-day and 7-day expiry reminders. Dispatch and the scheduler run it for
-- everyone; a collector running it only affects their own vehicle.
create or replace function public.run_vehicle_compliance_checks()
returns int
language plpgsql security definer set search_path = public
as $$
declare
  r record;
  n int := 0;
  v_all boolean := auth.uid() is null or public.is_ops();
begin
  if not v_all and public.current_app_role() is distinct from 'collector' then raise exception 'Not allowed'; end if;

  for r in
    select v.* from public.vehicles v
     where v.is_current and v.status = 'approved' and (v_all or v.collector_id = auth.uid())
       and exists (select 1 from public.vehicle_documents d where d.vehicle_id = v.id and d.expires_on < current_date)
     for update
  loop
    update public.vehicles set status = 'expired', status_reason = 'A required vehicle document has expired', updated_at = now()
     where id = r.id;
    perform public.take_collector_offline(r.collector_id, 'Collector''s vehicle documents expired; returned to queue');
    perform public.log_vehicle_event(r.id, 'expired', 'approved', 'expired', 'A required document passed its expiry date');
    perform public.notify_vehicle_owner(r.id, 'Vehicle document expired',
      'A vehicle document has expired, so you cannot go online. Upload a renewed document in Vehicle verification.');
    perform public.notify_ops_vehicle(r.id, 'Vehicle document expired', 'A collector''s vehicle document has expired.');
    n := n + 1;
  end loop;

  for r in
    select d.vehicle_id, d.kind, d.expires_on, d.expiry_notice_stage
      from public.vehicle_documents d
      join public.vehicles v on v.id = d.vehicle_id
     where v.is_current and v.status = 'approved' and (v_all or v.collector_id = auth.uid())
       and d.expires_on is not null and d.expires_on >= current_date and d.pending_storage_path is null
       and ((d.expires_on <= current_date + 7 and d.expiry_notice_stage < 2)
         or (d.expires_on <= current_date + 30 and d.expiry_notice_stage < 1))
  loop
    update public.vehicle_documents
       set expiry_notice_stage = case when r.expires_on <= current_date + 7 then 2 else 1 end
     where vehicle_id = r.vehicle_id and kind = r.kind;
    perform public.notify_vehicle_owner(r.vehicle_id, 'Vehicle document expiring soon',
      'Your ' || public.vehicle_document_label(r.kind) || ' expires on ' || to_char(r.expires_on, 'DD Mon YYYY')
      || '. Upload the renewed document before then to keep receiving jobs.');
  end loop;
  return n;
end;
$$;

-- Daily run when pg_cron is enabled (Supabase: Database → Extensions → pg_cron).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('vehicle-compliance-daily', '0 5 * * *', 'select public.run_vehicle_compliance_checks()');
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- Row Level Security and privileges
-- -----------------------------------------------------------------------------
alter table public.vehicles enable row level security;
alter table public.vehicle_photos enable row level security;
alter table public.vehicle_documents enable row level security;
alter table public.vehicle_inspections enable row level security;
alter table public.vehicle_verification_events enable row level security;

revoke all on public.vehicles, public.vehicle_photos, public.vehicle_documents,
              public.vehicle_inspections, public.vehicle_verification_events from anon;
revoke insert, update, delete on public.vehicles, public.vehicle_photos, public.vehicle_documents,
              public.vehicle_inspections, public.vehicle_verification_events from authenticated;

-- Collectors read their own vehicles; dispatch reads all. Writes only via functions.
create policy vehicles_select on public.vehicles for select to authenticated
  using (collector_id = auth.uid() or public.is_ops());
create policy vehicle_photos_select on public.vehicle_photos for select to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_photos.vehicle_id));
create policy vehicle_documents_select on public.vehicle_documents for select to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_documents.vehicle_id));
-- Inspection notes are internal to dispatch.
create policy vehicle_inspections_select on public.vehicle_inspections for select to authenticated
  using (public.is_ops());
create policy vehicle_events_select on public.vehicle_verification_events for select to authenticated
  using (collector_id = auth.uid() or public.is_ops());

-- -----------------------------------------------------------------------------
-- Storage: private bucket, path = <collector_id>/<vehicle_id>/<photos|documents>/<kind>/<file>
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('vehicle-files', 'vehicle-files', false, 10485760, array['image/jpeg', 'application/pdf'])
on conflict (id) do nothing;

create policy vehicle_files_upload on storage.objects for insert to authenticated
  with check (
    bucket_id = 'vehicle-files'
    and (storage.foldername(name))[1] = auth.uid()::text
    and exists (
      select 1 from public.vehicles v
       where v.id::text = (storage.foldername(name))[2]
         and v.collector_id = auth.uid()
         and v.is_current
         and (
           ((storage.foldername(name))[3] = 'photos'
              and (storage.foldername(name))[4] in ('front', 'rear', 'left_side', 'right_side', 'interior', 'waste_compartment', 'number_plate')
              and v.status in ('not_submitted', 'info_required', 'rejected'))
           or ((storage.foldername(name))[3] = 'documents'
              and (storage.foldername(name))[4] in ('registration', 'insurance', 'roadworthiness')
              and v.status in ('not_submitted', 'info_required', 'rejected', 'approved', 'expired'))
         )
    )
  );

create policy vehicle_files_read on storage.objects for select to authenticated
  using (bucket_id = 'vehicle-files' and ((storage.foldername(name))[1] = auth.uid()::text or public.is_ops()));

-- Collectors may remove files they replaced while their application is editable.
create policy vehicle_files_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'vehicle-files'
    and (storage.foldername(name))[1] = auth.uid()::text
    and exists (
      select 1 from public.vehicles v
       where v.id::text = (storage.foldername(name))[2] and v.collector_id = auth.uid()
         and v.status in ('not_submitted', 'info_required', 'rejected')
    )
    and not exists (select 1 from public.vehicle_photos p where p.storage_path = name)
    and not exists (select 1 from public.vehicle_documents d where d.storage_path = name or d.pending_storage_path = name)
  );

alter publication supabase_realtime add table public.vehicles, public.vehicle_documents;

-- -----------------------------------------------------------------------------
-- Existing collectors: open a draft application from their current details and
-- take everyone offline until their vehicle is verified. No data is removed.
-- -----------------------------------------------------------------------------
insert into public.vehicles (collector_id, vehicle_type, registration_number)
select c.collector_id, c.vehicle_type,
       case when upper(trim(c.vehicle_plate)) ~ '^[A-Z0-9][A-Z0-9 -]{1,19}$' then upper(trim(c.vehicle_plate)) end
  from public.collector_profiles c
 where not exists (select 1 from public.vehicles v where v.collector_id = c.collector_id);

insert into public.vehicle_verification_events (vehicle_id, collector_id, action, to_status, reason)
select v.id, v.collector_id, 'created', 'not_submitted', 'Vehicle verification introduced'
  from public.vehicles v
 where not exists (select 1 from public.vehicle_verification_events e where e.vehicle_id = v.id);

insert into public.notifications (user_id, vehicle_id, title, body)
select v.collector_id, v.id, 'Vehicle verification required',
       'DustBin now verifies every collector vehicle. Submit your vehicle details, photos and documents to keep receiving jobs.'
  from public.vehicles v where v.status = 'not_submitted' and v.is_current;

update public.collector_profiles set is_available = false, updated_at = now() where is_available;
