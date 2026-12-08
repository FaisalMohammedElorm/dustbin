-- =============================================================================
-- Production readiness
--   1. Notification metadata, push tokens, push delivery queue and log
--   2. More notification events (new requests, reminders, admin alerts, security)
--   3. Vehicle verification: 30/14/7/1-day reminders, document history,
--      inspection scheduling, inspection evidence, periodic re-inspection
--   4. Account deletion, password-change alerts, abuse limits
--   5. Announcements, client error log, health check, scheduled jobs
-- Additive only: no existing rows are removed.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Notifications: category, push state, de-duplication
-- -----------------------------------------------------------------------------
alter table public.profiles add column deleted_at timestamptz;
alter table public.profiles alter column phone drop not null;

alter table public.notifications
  add column category text not null default 'job'
    check (category in ('job', 'payment', 'vehicle', 'account', 'security', 'announcement', 'support')),
  add column push_status text not null default 'pending'
    check (push_status in ('pending', 'sending', 'sent', 'skipped', 'failed')),
  add column push_attempts smallint not null default 0,
  add column push_next_attempt_at timestamptz not null default now(),
  add column push_last_error text,
  add column pushed_at timestamptz,
  add column dedupe_key text;

-- Existing notifications were created before push existed; never send them.
update public.notifications
   set push_status = 'skipped',
       category = case when vehicle_id is not null then 'vehicle'
                       when job_id is null then 'account'
                       when title = 'Payment recorded' then 'payment'
                       else 'job' end;

create unique index notifications_dedupe_idx on public.notifications (user_id, dedupe_key) where dedupe_key is not null;
create index notifications_push_queue_idx on public.notifications (push_next_attempt_at)
  where push_status in ('pending', 'sending', 'failed');
create index notifications_unread_idx on public.notifications (user_id) where read_at is null;

-- One row per device. A token moves to whoever signed in on that device last.
create table public.push_tokens (
  token text primary key check (token ~ '^Expo(nent)?PushToken\[[^]]{8,200}\]$'),
  user_id uuid not null references public.profiles (id) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  device_name text check (char_length(device_name) <= 80),
  app_version text check (char_length(app_version) <= 20),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  disabled_at timestamptz,
  disabled_reason text
);
create index push_tokens_user_idx on public.push_tokens (user_id) where disabled_at is null;

-- Delivery log: one row per notification per device (Expo push ticket + receipt).
create table public.push_deliveries (
  id bigint generated always as identity primary key,
  notification_id uuid not null references public.notifications (id) on delete cascade,
  token text not null,
  ticket_id text,
  status text not null check (status in ('sent', 'error', 'delivered', 'failed')),
  error text,
  created_at timestamptz not null default now(),
  receipt_checked_at timestamptz
);
create index push_deliveries_receipts_idx on public.push_deliveries (created_at)
  where ticket_id is not null and receipt_checked_at is null;
create index push_deliveries_notification_idx on public.push_deliveries (notification_id);

-- Category defaults and "nothing to push to" are decided once, at insert.
create or replace function public.notifications_before_insert()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if new.category = 'job' then
    if new.vehicle_id is not null then new.category := 'vehicle';
    elsif new.job_id is null then new.category := 'account';
    elsif new.title = 'Payment recorded' then new.category := 'payment';
    end if;
  end if;
  if new.push_status = 'pending' and not exists (
    select 1 from public.push_tokens t where t.user_id = new.user_id and t.disabled_at is null
  ) then
    new.push_status := 'skipped';
  end if;
  return new;
end;
$$;
create trigger notifications_before_insert before insert on public.notifications
  for each row execute function public.notifications_before_insert();

-- Single internal entry point for every new notification. Bodies never contain
-- names, phone numbers or street addresses because they appear on lock screens.
create or replace function public.notify_user(
  p_user_id uuid, p_title text, p_body text, p_category text,
  p_job_id uuid default null, p_vehicle_id uuid default null, p_dedupe_key text default null)
returns void language plpgsql security definer set search_path = public
as $$
begin
  insert into public.notifications (user_id, job_id, vehicle_id, title, body, category, dedupe_key)
  select p.id, p_job_id, p_vehicle_id, p_title, p_body, p_category, p_dedupe_key
    from public.profiles p where p.id = p_user_id and p.deleted_at is null
  on conflict (user_id, dedupe_key) where dedupe_key is not null do nothing;
end;
$$;

create or replace function public.notify_ops(
  p_title text, p_body text, p_category text,
  p_job_id uuid default null, p_vehicle_id uuid default null, p_dedupe_key text default null)
returns void language plpgsql security definer set search_path = public
as $$
begin
  insert into public.notifications (user_id, job_id, vehicle_id, title, body, category, dedupe_key)
  select p.id, p_job_id, p_vehicle_id, p_title, p_body, p_category, p_dedupe_key
    from public.profiles p where p.role = 'ops' and p.deleted_at is null
  on conflict (user_id, dedupe_key) where dedupe_key is not null do nothing;
end;
$$;

-- Earlier helpers now route through notify_user so categories are consistent.
create or replace function public.notify_vehicle_owner(p_vehicle_id uuid, p_title text, p_body text)
returns void language plpgsql security definer set search_path = public
as $$
declare v_owner uuid;
begin
  select collector_id into v_owner from public.vehicles where id = p_vehicle_id;
  if v_owner is not null then perform public.notify_user(v_owner, p_title, p_body, 'vehicle', null, p_vehicle_id); end if;
end;
$$;

create or replace function public.notify_ops_vehicle(p_vehicle_id uuid, p_title text, p_body text)
returns void language sql security definer set search_path = public
as $$ select public.notify_ops(p_title, p_body, 'vehicle', null, p_vehicle_id) $$;

-- -----------------------------------------------------------------------------
-- Push token registration (client RPCs)
-- -----------------------------------------------------------------------------
create or replace function public.register_push_token(
  p_token text, p_platform text, p_device_name text default null, p_app_version text default null)
returns void language plpgsql security definer set search_path = public
as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null or not exists (select 1 from public.profiles where id = v_uid and deleted_at is null) then
    raise exception 'Sign in to turn on notifications';
  end if;
  if p_token is null or p_token !~ '^Expo(nent)?PushToken\[[^]]{8,200}\]$' then raise exception 'Invalid push token'; end if;
  if p_platform not in ('ios', 'android') then raise exception 'Unsupported platform'; end if;

  insert into public.push_tokens (token, user_id, platform, device_name, app_version)
  values (p_token, v_uid, p_platform, left(nullif(trim(p_device_name), ''), 80), left(nullif(trim(p_app_version), ''), 20))
  on conflict (token) do update
     set user_id = excluded.user_id, platform = excluded.platform, device_name = excluded.device_name,
         app_version = excluded.app_version, last_seen_at = now(), disabled_at = null, disabled_reason = null;

  -- Keep at most 10 active devices per account (oldest are retired).
  update public.push_tokens set disabled_at = now(), disabled_reason = 'device_limit'
   where token in (
     select token from public.push_tokens
      where user_id = v_uid and disabled_at is null
      order by last_seen_at desc offset 10
   );
end;
$$;

create or replace function public.unregister_push_token(p_token text)
returns void language sql security definer set search_path = public
as $$ delete from public.push_tokens where token = p_token and user_id = auth.uid() $$;

-- -----------------------------------------------------------------------------
-- Push worker API (service role only; called by the background-worker Edge Function)
-- -----------------------------------------------------------------------------
create or replace function public.claim_push_batch(p_limit int default 100)
returns table (
  notification_id uuid, user_id uuid, title text, body text, category text,
  job_id uuid, vehicle_id uuid, tokens text[], unread int)
language plpgsql security definer set search_path = public
as $$
#variable_conflict use_column
begin
  -- Anything older than a day is no longer worth interrupting someone for.
  update public.notifications set push_status = 'skipped', push_last_error = 'expired before delivery'
   where push_status in ('pending', 'failed', 'sending') and created_at < now() - interval '1 day';

  return query
  with picked as (
    select n.id from public.notifications n
     where (n.push_status in ('pending', 'failed') and n.push_next_attempt_at <= now() and n.push_attempts < 5)
        or (n.push_status = 'sending' and n.push_next_attempt_at < now() - interval '5 minutes')
     order by n.created_at
     limit greatest(1, least(p_limit, 500))
     for update skip locked
  ), claimed as (
    update public.notifications n
       set push_status = 'sending', push_attempts = n.push_attempts + 1, push_next_attempt_at = now()
      from picked where n.id = picked.id
    returning n.*
  )
  select c.id, c.user_id, c.title, c.body, c.category, c.job_id, c.vehicle_id,
         coalesce((select array_agg(t.token) from public.push_tokens t where t.user_id = c.user_id and t.disabled_at is null), '{}'),
         (select count(*)::int from public.notifications u where u.user_id = c.user_id and u.read_at is null)
    from claimed c;
end;
$$;

-- p_results: [{ "token": "...", "status": "ok" | "error", "id": "<ticket>", "error": "DeviceNotRegistered", "message": "..." }]
create or replace function public.complete_push(p_notification_id uuid, p_results jsonb)
returns void language plpgsql security definer set search_path = public
as $$
declare
  r jsonb;
  v_ok int := 0;
  v_retryable int := 0;
  v_attempts int;
  v_err text;
begin
  for r in select * from jsonb_array_elements(coalesce(p_results, '[]'::jsonb)) loop
    v_err := coalesce(r ->> 'error', left(r ->> 'message', 300));
    insert into public.push_deliveries (notification_id, token, ticket_id, status, error)
    values (p_notification_id, r ->> 'token', r ->> 'id',
            case when r ->> 'status' = 'ok' then 'sent' else 'error' end,
            case when r ->> 'status' = 'ok' then null else v_err end);
    if r ->> 'status' = 'ok' then
      v_ok := v_ok + 1;
    elsif r ->> 'error' = 'DeviceNotRegistered' then
      update public.push_tokens set disabled_at = now(), disabled_reason = 'DeviceNotRegistered' where token = r ->> 'token';
    elsif coalesce(r ->> 'error', '') not in ('MessageTooBig', 'InvalidCredentials', 'MismatchSenderId') then
      v_retryable := v_retryable + 1;
    end if;
  end loop;

  select push_attempts into v_attempts from public.notifications where id = p_notification_id;
  update public.notifications
     set push_status = case when v_ok > 0 then 'sent'
                            when jsonb_array_length(coalesce(p_results, '[]'::jsonb)) = 0 then 'skipped'
                            when v_retryable > 0 and v_attempts < 5 then 'failed'
                            else 'skipped' end,
         pushed_at = case when v_ok > 0 then now() else pushed_at end,
         push_last_error = case when v_ok > 0 then null else v_err end,
         -- Back off 1, 4, 9, 16 minutes between attempts.
         push_next_attempt_at = now() + make_interval(mins => coalesce(v_attempts, 1) * coalesce(v_attempts, 1))
   where id = p_notification_id;
end;
$$;

-- Whole-request failure (network, Expo outage): put the claimed notification back for retry.
create or replace function public.fail_push(p_notification_id uuid, p_error text)
returns void language sql security definer set search_path = public
as $$
  update public.notifications
     set push_status = case when push_attempts < 5 then 'failed' else 'skipped' end,
         push_last_error = left(p_error, 300),
         push_next_attempt_at = now() + make_interval(mins => push_attempts * push_attempts)
   where id = p_notification_id and push_status = 'sending';
$$;

create or replace function public.push_receipts_due(p_limit int default 1000)
returns table (ticket_id text) language sql stable security definer set search_path = public
as $$
  select d.ticket_id from public.push_deliveries d
   where d.ticket_id is not null and d.receipt_checked_at is null
     and d.created_at < now() - interval '15 minutes' and d.created_at > now() - interval '23 hours'
   order by d.created_at limit least(p_limit, 1000)
$$;

-- p_receipts: { "<ticket id>": { "status": "ok" | "error", "details": { "error": "DeviceNotRegistered" }, "message": "..." } }
create or replace function public.record_push_receipts(p_receipts jsonb)
returns void language plpgsql security definer set search_path = public
as $$
declare
  k text;
  r jsonb;
begin
  for k, r in select * from jsonb_each(coalesce(p_receipts, '{}'::jsonb)) loop
    update public.push_deliveries
       set status = case when r ->> 'status' = 'ok' then 'delivered' else 'failed' end,
           error = case when r ->> 'status' = 'ok' then null else coalesce(r -> 'details' ->> 'error', left(r ->> 'message', 300)) end,
           receipt_checked_at = now()
     where ticket_id = k;
    if r -> 'details' ->> 'error' = 'DeviceNotRegistered' then
      update public.push_tokens t set disabled_at = now(), disabled_reason = 'DeviceNotRegistered'
       where t.token in (select d.token from public.push_deliveries d where d.ticket_id = k);
    end if;
  end loop;
  -- Receipts Expo no longer holds are marked checked so they are not asked for again.
  update public.push_deliveries set receipt_checked_at = now()
   where ticket_id is not null and receipt_checked_at is null and created_at <= now() - interval '23 hours';
end;
$$;

-- Wakes the background worker straight after notifications are written, when
-- pg_net and the two Vault secrets are configured (see docs/setup.md). Without
-- them this is a no-op and the scheduled run delivers within a minute.
create or replace function public.invoke_background_worker(p_task text)
returns void language plpgsql security definer set search_path = public
as $$
declare
  v_url text;
  v_secret text;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_net') then return; end if;
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v_url using 'background_worker_url';
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v_secret using 'background_worker_secret';
  if v_url is null or v_secret is null then return; end if;
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 5000)'
    using v_url, jsonb_build_object('task', p_task),
          jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret);
exception when others then
  -- Delivery problems must never undo the action that created the notification.
  raise warning 'background worker not reached: %', sqlerrm;
end;
$$;

create or replace function public.notifications_after_insert()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if exists (select 1 from new_rows where push_status = 'pending') then
    perform public.invoke_background_worker('push');
  end if;
  return null;
end;
$$;
create trigger notifications_after_insert after insert on public.notifications
  referencing new table as new_rows
  for each statement execute function public.notifications_after_insert();

-- -----------------------------------------------------------------------------
-- 3a. Vehicle verification: new columns and tables
-- -----------------------------------------------------------------------------
alter table public.vehicles
  add column next_inspection_due date,
  -- 0 = none, 1 = 7-day reminder sent, 2 = overdue handled
  add column reinspection_notice_stage smallint not null default 0;

-- Reminder stages are now 1 = 30 days, 2 = 14 days, 3 = 7 days, 4 = 1 day.
-- The old stage 2 meant "7-day reminder sent".
update public.vehicle_documents set expiry_notice_stage = 3 where expiry_notice_stage = 2;

create table public.vehicle_document_history (
  id bigint generated always as identity primary key,
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  kind public.vehicle_document_kind not null,
  storage_path text not null,
  mime_type text not null,
  document_number text,
  expires_on date,
  uploaded_at timestamptz not null,
  outcome text not null check (outcome in ('superseded', 'renewal_rejected', 'renewal_replaced')),
  recorded_by uuid references public.profiles (id) on delete set null,
  recorded_at timestamptz not null default now()
);
create index vehicle_document_history_idx on public.vehicle_document_history (vehicle_id, kind, id desc);

create or replace function public.vehicle_documents_history()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if old.storage_path is distinct from new.storage_path then
    insert into public.vehicle_document_history
      (vehicle_id, kind, storage_path, mime_type, document_number, expires_on, uploaded_at, outcome, recorded_by)
    values (old.vehicle_id, old.kind, old.storage_path, old.mime_type, old.document_number, old.expires_on,
            old.uploaded_at, 'superseded', auth.uid());
  end if;
  if old.pending_storage_path is not null and old.pending_storage_path is distinct from new.pending_storage_path
     and old.pending_storage_path is distinct from new.storage_path then
    insert into public.vehicle_document_history
      (vehicle_id, kind, storage_path, mime_type, document_number, expires_on, uploaded_at, outcome, recorded_by)
    values (old.vehicle_id, old.kind, old.pending_storage_path, old.pending_mime_type, old.pending_document_number,
            old.pending_expires_on, old.pending_uploaded_at,
            case when new.pending_storage_path is null then 'renewal_rejected' else 'renewal_replaced' end, auth.uid());
  end if;
  return new;
end;
$$;
create trigger vehicle_documents_history after update on public.vehicle_documents
  for each row execute function public.vehicle_documents_history();

create table public.vehicle_inspection_appointments (
  id bigint generated always as identity primary key,
  vehicle_id uuid not null references public.vehicles (id) on delete cascade,
  scheduled_for timestamptz not null,
  location text not null check (char_length(location) between 2 and 200),
  notes text check (char_length(notes) <= 500),
  purpose text not null default 'verification' check (purpose in ('verification', 'reinspection')),
  status text not null default 'scheduled' check (status in ('scheduled', 'completed', 'cancelled', 'missed')),
  cancel_reason text check (char_length(cancel_reason) <= 300),
  inspection_id bigint references public.vehicle_inspections (id) on delete set null,
  reminder_sent_at timestamptz,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index vehicle_appointments_vehicle_idx on public.vehicle_inspection_appointments (vehicle_id, scheduled_for desc);
create index vehicle_appointments_due_idx on public.vehicle_inspection_appointments (scheduled_for) where status = 'scheduled';

create table public.vehicle_inspection_evidence (
  id bigint generated always as identity primary key,
  inspection_id bigint not null references public.vehicle_inspections (id) on delete cascade,
  storage_path text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg', 'application/pdf')),
  caption text check (char_length(caption) <= 200),
  uploaded_by uuid references public.profiles (id) on delete set null,
  uploaded_at timestamptz not null default now()
);
create index vehicle_evidence_inspection_idx on public.vehicle_inspection_evidence (inspection_id);

-- Checklist covers cleanliness, mechanical condition, damage, roadworthiness,
-- waste storage capacity, containment and safety. Earlier inspections keep
-- their original keys in their jsonb record.
create or replace function public.vehicle_checklist_items()
returns text[] language sql immutable
as $$
  select array['clean_and_hygienic', 'mechanical_condition', 'no_significant_damage', 'roadworthy',
               'waste_storage_capacity', 'leak_proof', 'safety_equipment', 'regulatory_compliant']
$$;

-- -----------------------------------------------------------------------------
-- 3b. Operating gate (adds overdue re-inspection) with an internal variant that
--     triggers can call on behalf of other users.
-- -----------------------------------------------------------------------------
create or replace function public.collector_block_reason_internal(p_uid uuid)
returns text language plpgsql stable security definer set search_path = public
as $$
declare
  c public.collector_profiles;
  v public.vehicles;
begin
  select * into c from public.collector_profiles where collector_id = p_uid;
  if not found then return 'Only verified collectors can do this'; end if;
  if exists (select 1 from public.profiles where id = p_uid and deleted_at is not null) then return 'This account has been deleted'; end if;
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
  if exists (select 1 from public.vehicle_documents d where d.vehicle_id = v.id and d.expires_on < current_date) then
    return 'A vehicle document has expired. Upload a valid document in Vehicle verification to continue.';
  end if;
  if v.next_inspection_due is not null and v.next_inspection_due < current_date then
    return 'Your vehicle is overdue for its re-inspection. Contact DustBin to book it.';
  end if;
  if c.status <> 'approved' then return 'Your collector account is awaiting verification by DustBin.'; end if;
  return null;
end;
$$;

create or replace function public.collector_block_reason(p_uid uuid)
returns text language plpgsql stable security definer set search_path = public
as $$
begin
  if auth.uid() is not null and p_uid is distinct from auth.uid() and not public.is_ops() then
    raise exception 'Not allowed';
  end if;
  return public.collector_block_reason_internal(p_uid);
end;
$$;

-- -----------------------------------------------------------------------------
-- 3c. Inspections: scheduling, recording (review and periodic), evidence
-- -----------------------------------------------------------------------------
create or replace function public.schedule_vehicle_inspection(
  p_vehicle_id uuid, p_scheduled_for timestamptz, p_location text, p_notes text default null)
returns public.vehicle_inspection_appointments
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_row public.vehicle_inspection_appointments;
  v_when text;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status in ('not_submitted', 'rejected') then raise exception 'Inspections are booked for submitted or approved vehicles'; end if;
  if p_scheduled_for is null or p_scheduled_for < now() then raise exception 'Choose a time in the future'; end if;
  if p_scheduled_for > now() + interval '90 days' then raise exception 'Book inspections within the next 90 days'; end if;
  if char_length(trim(coalesce(p_location, ''))) < 2 then raise exception 'Enter where the inspection will take place'; end if;

  insert into public.vehicle_inspection_appointments (vehicle_id, scheduled_for, location, notes, purpose, created_by)
  values (v.id, p_scheduled_for, left(trim(p_location), 200), nullif(left(trim(p_notes), 500), ''),
          case when v.status in ('approved', 'suspended', 'expired') then 'reinspection' else 'verification' end, auth.uid())
  returning * into v_row;

  v_when := to_char(p_scheduled_for at time zone 'Africa/Accra', 'Dy DD Mon, HH24:MI');
  perform public.log_vehicle_event(v.id, 'inspection_scheduled', v.status, v.status, v_when || ' at ' || v_row.location);
  perform public.notify_vehicle_owner(v.id, 'Vehicle inspection booked',
    'Bring your vehicle for inspection on ' || v_when || ' at ' || v_row.location || '.');
  return v_row;
end;
$$;

create or replace function public.cancel_vehicle_inspection(p_appointment_id bigint, p_reason text)
returns public.vehicle_inspection_appointments
language plpgsql security definer set search_path = public
as $$
declare v_row public.vehicle_inspection_appointments;
begin
  perform public.require_ops();
  if char_length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason for cancelling'; end if;
  update public.vehicle_inspection_appointments
     set status = 'cancelled', cancel_reason = left(trim(p_reason), 300), updated_at = now()
   where id = p_appointment_id and status = 'scheduled'
  returning * into v_row;
  if v_row.id is null then raise exception 'Only a booked inspection can be cancelled'; end if;
  perform public.log_vehicle_event(v_row.vehicle_id, 'inspection_cancelled', null, null, v_row.cancel_reason);
  perform public.notify_vehicle_owner(v_row.vehicle_id, 'Vehicle inspection cancelled',
    'Your inspection on ' || to_char(v_row.scheduled_for at time zone 'Africa/Accra', 'Dy DD Mon, HH24:MI')
    || ' was cancelled: ' || left(v_row.cancel_reason, 150));
  return v_row;
end;
$$;

drop function public.record_vehicle_inspection(uuid, public.inspection_method, jsonb, text, text, timestamptz);

create or replace function public.record_vehicle_inspection(
  p_vehicle_id uuid, p_method public.inspection_method, p_checklist jsonb,
  p_location text default null, p_notes text default null, p_inspected_at timestamptz default null,
  p_next_due date default null)
returns public.vehicle_inspections
language plpgsql security definer set search_path = public
as $$
declare
  v public.vehicles;
  v_row public.vehicle_inspections;
  v_items text[] := public.vehicle_checklist_items();
  v_passed boolean;
  v_periodic boolean;
  k text;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status not in ('pending_verification', 'under_review', 'approved', 'suspended') then
    raise exception 'Inspections are recorded while an application is under review, or for an approved or suspended vehicle';
  end if;
  v_periodic := v.status in ('approved', 'suspended');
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
  if p_next_due is not null and (p_next_due <= current_date or p_next_due > current_date + interval '2 years') then
    raise exception 'Choose a re-inspection date within the next two years';
  end if;
  v_passed := not exists (select 1 from unnest(v_items) i where (p_checklist ->> i)::boolean is not true);
  if not v_passed and char_length(trim(coalesce(p_notes, ''))) < 5 then
    raise exception 'Add notes explaining the failed checks';
  end if;

  if v.status = 'pending_verification' then
    update public.vehicles set status = 'under_review', review_started_at = now(), reviewed_by = auth.uid(), updated_at = now()
     where id = v.id;
    perform public.log_vehicle_event(v.id, 'review_started', 'pending_verification', 'under_review', null);
    perform public.notify_vehicle_owner(v.id, 'Vehicle under review', 'DustBin has started reviewing your vehicle.');
    v.status := 'under_review';
  end if;

  insert into public.vehicle_inspections (vehicle_id, inspector_id, method, checklist, passed, location, notes, inspected_at)
  values (v.id, auth.uid(), p_method, p_checklist, v_passed, nullif(left(trim(p_location), 200), ''),
          nullif(left(trim(p_notes), 1000), ''), coalesce(p_inspected_at, now()))
  returning * into v_row;

  if p_method = 'physical' then
    update public.vehicle_inspection_appointments set status = 'completed', inspection_id = v_row.id, updated_at = now()
     where vehicle_id = v.id and status = 'scheduled' and scheduled_for <= now() + interval '1 day';
  end if;
  if p_next_due is not null or (v_periodic and v_passed) then
    update public.vehicles set next_inspection_due = p_next_due, reinspection_notice_stage = 0, updated_at = now() where id = v.id;
  end if;

  perform public.log_vehicle_event(v.id,
    case when v_periodic then 'periodic_' else '' end || p_method || '_inspection_' || case when v_passed then 'passed' else 'failed' end,
    v.status, v.status, v_row.notes);

  if v_periodic then
    if v_passed then
      perform public.notify_vehicle_owner(v.id, 'Vehicle re-inspection passed', 'Your vehicle passed its re-inspection.');
    elsif v.status = 'approved' then
      -- A vehicle that no longer meets the standard stops operating straight away.
      update public.vehicles
         set status = 'suspended', status_reason = left('Failed re-inspection: ' || trim(p_notes), 500),
             decided_at = now(), reviewed_by = auth.uid(), updated_at = now()
       where id = v.id;
      perform public.take_collector_offline(v.collector_id, 'Collector''s vehicle failed re-inspection; returned to queue');
      perform public.log_vehicle_event(v.id, 'suspended', 'approved', 'suspended', 'Failed re-inspection');
      perform public.notify_vehicle_owner(v.id, 'Vehicle verification suspended',
        'Your vehicle did not pass its re-inspection. DustBin will contact you about the next steps.');
    end if;
  end if;
  return v_row;
end;
$$;

create or replace function public.add_inspection_evidence(
  p_inspection_id bigint, p_storage_path text, p_mime_type text, p_caption text default null)
returns public.vehicle_inspection_evidence
language plpgsql security definer set search_path = public
as $$
declare
  i public.vehicle_inspections;
  v_row public.vehicle_inspection_evidence;
begin
  perform public.require_ops();
  select * into i from public.vehicle_inspections where id = p_inspection_id;
  if not found then raise exception 'Inspection not found'; end if;
  if split_part(p_storage_path, '/', 1) <> 'inspections' or split_part(p_storage_path, '/', 2) <> i.vehicle_id::text
     or split_part(p_storage_path, '/', 3) <> i.id::text or split_part(p_storage_path, '/', 4) = '' then
    raise exception 'Invalid evidence path';
  end if;
  if p_mime_type not in ('image/jpeg', 'application/pdf') then raise exception 'Upload a photo or a PDF'; end if;
  if (select count(*) from public.vehicle_inspection_evidence where inspection_id = i.id) >= 12 then
    raise exception 'An inspection can have up to 12 attachments';
  end if;
  insert into public.vehicle_inspection_evidence (inspection_id, storage_path, mime_type, caption, uploaded_by)
  values (i.id, p_storage_path, p_mime_type, nullif(left(trim(p_caption), 200), ''), auth.uid())
  returning * into v_row;
  perform public.log_vehicle_event(i.vehicle_id, 'inspection_evidence_added', null, null, v_row.caption);
  return v_row;
end;
$$;

-- Periodic re-inspection date for an approved vehicle (NULL clears it).
create or replace function public.set_vehicle_reinspection(p_vehicle_id uuid, p_due_on date, p_reason text default null)
returns public.vehicles
language plpgsql security definer set search_path = public
as $$
declare v public.vehicles;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found then raise exception 'Vehicle not found'; end if;
  if v.status not in ('approved', 'suspended', 'expired') then raise exception 'Re-inspections apply to approved vehicles'; end if;
  if p_due_on is not null and (p_due_on < current_date or p_due_on > current_date + interval '2 years') then
    raise exception 'Choose a date within the next two years';
  end if;
  update public.vehicles set next_inspection_due = p_due_on, reinspection_notice_stage = 0, updated_at = now()
   where id = v.id returning * into v;
  perform public.log_vehicle_event(v.id, case when p_due_on is null then 'reinspection_cleared' else 'reinspection_required' end,
    v.status, v.status,
    concat_ws(' · ', to_char(p_due_on, 'DD Mon YYYY'), nullif(left(trim(p_reason), 300), '')));
  if p_due_on is not null then
    perform public.notify_vehicle_owner(v.id, 'Vehicle re-inspection required',
      'DustBin needs to re-inspect your vehicle by ' || to_char(p_due_on, 'DD Mon YYYY') || '. We will contact you to book it.');
  end if;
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
  v_last_passed boolean;
begin
  perform public.require_ops();
  select * into v from public.vehicles where id = p_vehicle_id and is_current for update;
  if not found or v.status <> 'suspended' then raise exception 'Only a suspended vehicle can be reinstated'; end if;
  v_missing := public.vehicle_missing_requirements(v.id);
  if cardinality(v_missing) > 0 then
    raise exception 'Cannot reinstate: missing or expired items (%)', array_to_string(v_missing, ', ');
  end if;
  select passed into v_last_passed from public.vehicle_inspections where vehicle_id = v.id order by id desc limit 1;
  if v_last_passed is false then raise exception 'Record a passing inspection before reinstating this vehicle'; end if;
  if v.next_inspection_due is not null and v.next_inspection_due < current_date then
    raise exception 'Record the overdue re-inspection before reinstating this vehicle';
  end if;
  update public.vehicles set status = 'approved', status_reason = null, decided_at = now(), reviewed_by = auth.uid(), updated_at = now()
   where id = v.id returning * into v;
  perform public.log_vehicle_event(v.id, 'reinstated', 'suspended', 'approved', nullif(left(trim(p_note), 500), ''));
  perform public.notify_vehicle_owner(v.id, 'Vehicle reinstated', 'Your vehicle verification has been reinstated. You can go online again.');
  return v;
end;
$$;

-- -----------------------------------------------------------------------------
-- 3d. Daily compliance: expiry, 30/14/7/1-day reminders, inspections
-- -----------------------------------------------------------------------------
create or replace function public.run_vehicle_compliance_checks()
returns int
language plpgsql security definer set search_path = public
as $$
declare
  r record;
  n int := 0;
  v_all boolean := auth.uid() is null or public.is_ops();
  v_stage int;
  v_days int;
begin
  if not v_all and public.current_app_role() is distinct from 'collector' then raise exception 'Not allowed'; end if;

  -- Expired documents: vehicle expires, collector goes offline, unstarted jobs return to the queue.
  -- Jobs already under way (en route or later) are left to finish.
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

  -- Reminders 30, 14, 7 and 1 day(s) before expiry (each sent once).
  for r in
    select d.vehicle_id, d.kind, d.expires_on, d.expiry_notice_stage
      from public.vehicle_documents d
      join public.vehicles v on v.id = d.vehicle_id
     where v.is_current and v.status = 'approved' and (v_all or v.collector_id = auth.uid())
       and d.expires_on is not null and d.expires_on >= current_date and d.expires_on <= current_date + 30
       and d.pending_storage_path is null
  loop
    v_days := r.expires_on - current_date;
    v_stage := case when v_days <= 1 then 4 when v_days <= 7 then 3 when v_days <= 14 then 2 else 1 end;
    continue when v_stage <= r.expiry_notice_stage;
    update public.vehicle_documents set expiry_notice_stage = v_stage where vehicle_id = r.vehicle_id and kind = r.kind;
    perform public.notify_vehicle_owner(r.vehicle_id,
      case when v_days <= 1 then 'Vehicle document expires ' || case when v_days = 0 then 'today' else 'tomorrow' end
           else 'Vehicle document expiring soon' end,
      'Your ' || public.vehicle_document_label(r.kind) || ' expires on ' || to_char(r.expires_on, 'DD Mon YYYY')
      || ' (' || case when v_days = 0 then 'today' when v_days = 1 then 'in 1 day' else 'in ' || v_days || ' days' end
      || '). Upload the renewed document before then to keep receiving jobs.');
  end loop;

  -- Inspection appointments: reminder within 24 hours; flag ones never recorded.
  for r in
    select a.*, v.collector_id from public.vehicle_inspection_appointments a
      join public.vehicles v on v.id = a.vehicle_id
     where a.status = 'scheduled' and a.reminder_sent_at is null
       and a.scheduled_for between now() and now() + interval '24 hours'
       and (v_all or v.collector_id = auth.uid())
  loop
    update public.vehicle_inspection_appointments set reminder_sent_at = now() where id = r.id;
    perform public.notify_vehicle_owner(r.vehicle_id, 'Vehicle inspection coming up',
      'Your vehicle inspection is on ' || to_char(r.scheduled_for at time zone 'Africa/Accra', 'Dy DD Mon, HH24:MI')
      || ' at ' || r.location || '.');
    if v_all then
      perform public.notify_ops('Vehicle inspection due', 'A vehicle inspection is booked for '
        || to_char(r.scheduled_for at time zone 'Africa/Accra', 'Dy DD Mon, HH24:MI') || ' at ' || r.location || '.',
        'vehicle', null, r.vehicle_id, 'appointment-due:' || r.id);
    end if;
  end loop;
  if v_all then
    for r in
      update public.vehicle_inspection_appointments set status = 'missed', updated_at = now()
       where status = 'scheduled' and scheduled_for < now() - interval '12 hours'
      returning id, vehicle_id
    loop
      perform public.log_vehicle_event(r.vehicle_id, 'inspection_missed', null, null, null);
      perform public.notify_ops('Vehicle inspection not recorded',
        'A booked vehicle inspection has passed without a result. Record it or book a new time.', 'vehicle', null, r.vehicle_id);
    end loop;
  end if;

  -- Periodic re-inspection: 7-day reminder, then offline once overdue.
  for r in
    select v.* from public.vehicles v
     where v.is_current and v.status = 'approved' and v.next_inspection_due is not null
       and (v_all or v.collector_id = auth.uid())
       and ((v.next_inspection_due < current_date and v.reinspection_notice_stage < 2)
         or (v.next_inspection_due <= current_date + 7 and v.reinspection_notice_stage < 1))
     for update
  loop
    if r.next_inspection_due < current_date then
      update public.vehicles set reinspection_notice_stage = 2, updated_at = now() where id = r.id;
      perform public.take_collector_offline(r.collector_id, 'Collector''s vehicle re-inspection overdue; returned to queue');
      perform public.log_vehicle_event(r.id, 'reinspection_overdue', r.status, r.status, null);
      perform public.notify_vehicle_owner(r.id, 'Vehicle re-inspection overdue',
        'Your vehicle re-inspection is overdue, so you cannot go online. Contact DustBin to book it.');
      perform public.notify_ops_vehicle(r.id, 'Vehicle re-inspection overdue', 'A collector''s vehicle is overdue for re-inspection.');
    else
      update public.vehicles set reinspection_notice_stage = 1, updated_at = now() where id = r.id;
      perform public.notify_vehicle_owner(r.id, 'Vehicle re-inspection due soon',
        'Your vehicle must be re-inspected by ' || to_char(r.next_inspection_due, 'DD Mon YYYY') || '.');
    end if;
  end loop;
  return n;
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. Notification events
-- -----------------------------------------------------------------------------
-- Job status notifications: customer confirmation of a new request, alerts to
-- eligible online collectors, and dispatch alerts for reported problems.
create or replace function public.job_events_notify()
returns trigger language plpgsql security definer set search_path = public
as $$
declare
  v_job public.jobs;
  v_title text;
  v_body text;
begin
  select * into v_job from public.jobs where id = new.job_id;

  v_title := case new.status
    when 'pending' then 'Pickup requested'
    when 'assigned' then 'Collector being assigned'
    when 'accepted' then 'Collector confirmed'
    when 'en_route' then 'Collector on the way'
    when 'arrived' then 'Collector has arrived'
    when 'collecting' then 'Collection in progress'
    when 'completed' then 'Pickup completed'
    when 'cancelled' then 'Pickup cancelled'
    when 'failed' then 'Pickup needs attention'
  end;
  v_body := 'Pickup ' || v_job.reference || ': ' || coalesce(new.note, v_title) || '.';

  if new.actor_id is distinct from v_job.customer_id then
    insert into public.notifications (user_id, job_id, title, body, category)
    select v_job.customer_id, v_job.id, v_title, v_body, 'job'
      from public.profiles p where p.id = v_job.customer_id and p.notify_job_updates and p.deleted_at is null;
  elsif new.status = 'pending' and not exists (
    select 1 from public.job_events e where e.job_id = new.job_id and e.id <> new.id
  ) then
    insert into public.notifications (user_id, job_id, title, body, category)
    select v_job.customer_id, v_job.id, 'Pickup request received',
           'Pickup ' || v_job.reference || ' is booked. We will let you know when a collector is assigned.', 'job'
      from public.profiles p where p.id = v_job.customer_id and p.notify_job_updates and p.deleted_at is null;
  end if;

  if new.status = 'assigned' and v_job.collector_id is not null then
    perform public.notify_user(v_job.collector_id, 'New job assigned to you',
      'Pickup ' || v_job.reference || ' was assigned by dispatch. Accept or decline it.', 'job', v_job.id);
  elsif new.status = 'cancelled' and v_job.collector_id is not null and new.actor_id is distinct from v_job.collector_id then
    perform public.notify_user(v_job.collector_id, 'Job cancelled', 'Pickup ' || v_job.reference || ' was cancelled.', 'job', v_job.id);
  elsif new.status = 'failed' then
    perform public.notify_ops('Pickup needs attention',
      'Pickup ' || v_job.reference || ': the collector reported a problem.', 'job', v_job.id);
  elsif new.status = 'pending' then
    -- Open job: alert online collectors who can operate and whose vehicle suits the service.
    insert into public.notifications (user_id, job_id, title, body, category)
    select c.collector_id, v_job.id, 'New pickup available',
           'A ' || coalesce(s.name, 'pickup') || ' request is open in ' || coalesce(l.name, 'your area') || '.', 'job'
      from public.collector_profiles c
      join public.profiles p on p.id = c.collector_id
      join public.service_categories s on s.code = v_job.service_category
      left join public.localities l on l.code = v_job.locality_code
     where c.is_available and p.notify_job_updates and p.deleted_at is null
       and c.collector_id is distinct from new.actor_id
       and c.vehicle_type = any (s.allowed_vehicles)
       and not exists (select 1 from public.job_declines d where d.job_id = v_job.id and d.collector_id = c.collector_id)
       and public.collector_block_reason_internal(c.collector_id) is null;
  end if;
  return new;
end;
$$;

-- Scheduled pickup reminders (about an hour before), run by the scheduler.
alter table public.jobs add column reminder_sent_at timestamptz;

create or replace function public.send_scheduled_pickup_reminders()
returns int language plpgsql security definer set search_path = public
as $$
declare
  r record;
  n int := 0;
begin
  if auth.uid() is not null and not public.is_ops() then raise exception 'Not allowed'; end if;
  for r in
    update public.jobs set reminder_sent_at = now()
     where status in ('pending', 'assigned', 'accepted') and reminder_sent_at is null and scheduled_for is not null
       and scheduled_for between now() and now() + interval '75 minutes'
    returning id, reference, customer_id, collector_id, status, scheduled_for
  loop
    insert into public.notifications (user_id, job_id, title, body, category)
    select r.customer_id, r.id, 'Pickup coming up',
           'Pickup ' || r.reference || ' is scheduled for ' || to_char(r.scheduled_for at time zone 'Africa/Accra', 'HH24:MI') || '.', 'job'
      from public.profiles p where p.id = r.customer_id and p.notify_job_updates and p.deleted_at is null;
    if r.collector_id is not null and r.status = 'accepted' then
      perform public.notify_user(r.collector_id, 'Pickup coming up',
        'Pickup ' || r.reference || ' is scheduled for ' || to_char(r.scheduled_for at time zone 'Africa/Accra', 'HH24:MI') || '.', 'job', r.id);
    elsif r.status = 'pending' then
      perform public.notify_ops('Scheduled pickup unassigned',
        'Pickup ' || r.reference || ' is due within the hour and has no collector.', 'job', r.id);
    end if;
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- New collector registrations and support requests alert dispatch.
create or replace function public.collector_profiles_notify_ops()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_ops('New collector registered',
    'A new collector signed up and needs vehicle and account verification.', 'account');
  return new;
end;
$$;
create trigger collector_profiles_notify_ops after insert on public.collector_profiles
  for each row execute function public.collector_profiles_notify_ops();

create or replace function public.support_tickets_notify()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform public.notify_ops('New support request',
      'A ' || replace(new.category::text, '_', ' ') || ' request was submitted.', 'support', new.job_id);
  elsif new.status is distinct from old.status then
    perform public.notify_user(new.user_id, 'Support request updated',
      'Your support request is now ' || replace(new.status::text, '_', ' ') || '.', 'support', new.job_id);
  end if;
  return new;
end;
$$;
create trigger support_tickets_notify after insert or update of status on public.support_tickets
  for each row execute function public.support_tickets_notify();

-- Account status changes made by dispatch reach the collector.
create or replace function public.set_collector_status(p_collector_id uuid, p_status public.collector_status)
returns public.collector_profiles
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.collector_profiles;
  v_from public.collector_status;
begin
  if not public.is_ops() then raise exception 'Only dispatch can verify collectors'; end if;
  select status into v_from from public.collector_profiles where collector_id = p_collector_id;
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
  if v_from is distinct from p_status then
    perform public.notify_user(p_collector_id,
      case p_status when 'approved' then 'Collector account approved'
                    when 'suspended' then 'Collector account suspended'
                    else 'Collector account under review' end,
      case p_status when 'approved' then 'Your collector account is verified.'
                    when 'suspended' then 'Your collector account is suspended. Contact DustBin support.'
                    else 'DustBin is reviewing your collector account.' end,
      'account');
  end if;
  return v_row;
end;
$$;

-- Security alert whenever a password changes (reset or change in settings).
create or replace function public.notify_password_changed()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_user(new.id, 'Password changed',
    'Your DustBin Africa password was changed. If this was not you, reset your password and contact support.',
    'security', null, null, 'password-changed:' || to_char(now(), 'YYYYMMDDHH24MISS'));
  return new;
end;
$$;
create trigger on_auth_password_changed after update of encrypted_password on auth.users
  for each row when (old.encrypted_password is distinct from new.encrypted_password and new.encrypted_password is not null)
  execute function public.notify_password_changed();

-- -----------------------------------------------------------------------------
-- 5a. Announcements from dispatch
-- -----------------------------------------------------------------------------
create table public.announcements (
  id bigint generated always as identity primary key,
  title text not null check (char_length(title) between 3 and 80),
  body text not null check (char_length(body) between 10 and 400),
  audience text not null check (audience in ('all', 'customer', 'collector', 'partner')),
  important boolean not null default false,
  recipients int not null default 0,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create or replace function public.send_announcement(p_title text, p_body text, p_audience text, p_important boolean default false)
returns public.announcements
language plpgsql security definer set search_path = public
as $$
declare
  v_row public.announcements;
  v_count int;
begin
  if not public.is_ops() then raise exception 'Only DustBin administrators can send announcements'; end if;
  if p_audience not in ('all', 'customer', 'collector', 'partner') then raise exception 'Choose who should receive it'; end if;
  if char_length(trim(coalesce(p_title, ''))) < 3 then raise exception 'Add a short title'; end if;
  if char_length(trim(coalesce(p_body, ''))) < 10 then raise exception 'Write the announcement (at least 10 characters)'; end if;
  if (select count(*) from public.announcements where created_at > now() - interval '1 hour') >= 5 then
    raise exception 'Too many announcements in the last hour. Try again later.';
  end if;

  insert into public.announcements (title, body, audience, important, created_by)
  values (left(trim(p_title), 80), left(trim(p_body), 400), p_audience, coalesce(p_important, false), auth.uid())
  returning * into v_row;

  -- Opted-in users receive normal announcements; important ones reach everyone.
  insert into public.notifications (user_id, title, body, category, dedupe_key)
  select p.id, v_row.title, v_row.body, 'announcement', 'announcement:' || v_row.id
    from public.profiles p
   where p.deleted_at is null and p.role <> 'ops'
     and (p_audience = 'all' or p.role::text = p_audience)
     and (v_row.important or p.notify_announcements);
  get diagnostics v_count = row_count;
  update public.announcements set recipients = v_count where id = v_row.id returning * into v_row;
  return v_row;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4a. Abuse limits (server-side, so modified or old apps cannot bypass them)
-- -----------------------------------------------------------------------------
create or replace function public.jobs_insert_limits()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if (select count(*) from public.jobs
       where customer_id = new.customer_id and status in ('pending', 'assigned', 'accepted', 'en_route', 'arrived', 'collecting')) >= 5 then
    raise exception 'You already have 5 open pickups. Wait for one to finish or cancel one first.';
  end if;
  if (select count(*) from public.jobs where customer_id = new.customer_id and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Too many pickup requests in the last hour. Try again later.';
  end if;
  return new;
end;
$$;
create trigger jobs_insert_limits before insert on public.jobs
  for each row execute function public.jobs_insert_limits();

create or replace function public.support_tickets_limits()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if (select count(*) from public.support_tickets where user_id = new.user_id and created_at > now() - interval '1 day') >= 10 then
    raise exception 'You have sent 10 requests today. Our team will reply to those first.';
  end if;
  return new;
end;
$$;
create trigger support_tickets_limits before insert on public.support_tickets
  for each row execute function public.support_tickets_limits();

-- -----------------------------------------------------------------------------
-- 4b. Account deletion (App Store / Play requirement)
-- Personal data is removed or anonymised; pickup, payment and payout records are
-- kept (with the name removed) because they are financial records.
-- -----------------------------------------------------------------------------
create table public.account_deletions (
  user_id uuid primary key,
  role public.app_role not null,
  deleted_at timestamptz not null default now()
);

-- Files removed by the background worker through the Storage API (deleting
-- storage.objects rows in SQL would leave the files behind).
create table public.storage_purge_queue (
  id bigint generated always as identity primary key,
  bucket text not null,
  path text not null,
  reason text not null,
  attempts smallint not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  purged_at timestamptz,
  unique (bucket, path)
);

create or replace function public.delete_my_account(p_confirmation text)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.app_role;
begin
  if v_uid is null then raise exception 'You are not signed in'; end if;
  if upper(trim(coalesce(p_confirmation, ''))) <> 'DELETE' then raise exception 'Type DELETE to confirm'; end if;
  select role into v_role from public.profiles where id = v_uid and deleted_at is null;
  if not found then raise exception 'Account not found'; end if;
  if v_role = 'ops' then raise exception 'Administrator accounts are removed by another administrator.'; end if;
  if exists (select 1 from public.jobs where customer_id = v_uid
              and status in ('pending', 'assigned', 'accepted', 'en_route', 'arrived', 'collecting')) then
    raise exception 'Cancel or wait for your open pickups to finish before deleting your account.';
  end if;
  if exists (select 1 from public.jobs where collector_id = v_uid and status in ('en_route', 'arrived', 'collecting')) then
    raise exception 'Finish the pickup you are working on before deleting your account.';
  end if;

  if v_role = 'collector' then
    perform public.take_collector_offline(v_uid, 'Collector account deleted; returned to queue');
    insert into public.storage_purge_queue (bucket, path, reason)
    select 'vehicle-files', p, 'account_deleted' from (
      select ph.storage_path as p from public.vehicle_photos ph join public.vehicles v on v.id = ph.vehicle_id where v.collector_id = v_uid
      union select d.storage_path from public.vehicle_documents d join public.vehicles v on v.id = d.vehicle_id where v.collector_id = v_uid
      union select d.pending_storage_path from public.vehicle_documents d join public.vehicles v on v.id = d.vehicle_id where v.collector_id = v_uid
      union select h.storage_path from public.vehicle_document_history h join public.vehicles v on v.id = h.vehicle_id where v.collector_id = v_uid
      union select e.storage_path from public.vehicle_inspection_evidence e
              join public.vehicle_inspections i on i.id = e.inspection_id
              join public.vehicles v on v.id = i.vehicle_id where v.collector_id = v_uid
    ) s where p is not null
    on conflict (bucket, path) do nothing;
    delete from public.vehicles where collector_id = v_uid;
    update public.collector_profiles
       set vehicle_plate = null, service_area = null, status = 'suspended', is_available = false, updated_at = now()
     where collector_id = v_uid;
  end if;

  delete from public.saved_addresses where user_id = v_uid;
  delete from public.push_tokens where user_id = v_uid;
  delete from public.notifications where user_id = v_uid;
  update public.profiles
     set full_name = 'Deleted user', phone = null, organization_name = null,
         notify_job_updates = false, notify_payment_updates = false, notify_announcements = false,
         deleted_at = now(), updated_at = now()
   where id = v_uid;
  insert into public.account_deletions (user_id, role) values (v_uid, v_role) on conflict do nothing;

  -- Sign-in is disabled and the email freed; existing sessions are revoked.
  update auth.users
     set email = 'deleted-' || v_uid || '@deleted.invalid', phone = null, encrypted_password = null,
         raw_user_meta_data = '{}'::jsonb, banned_until = '2999-12-31'::timestamptz
   where id = v_uid;
  begin delete from auth.identities where user_id = v_uid; exception when others then null; end;
  begin delete from auth.sessions where user_id = v_uid; exception when others then null; end;
  begin delete from auth.refresh_tokens where user_id = v_uid::text; exception when others then null; end;
end;
$$;

create or replace function public.claim_storage_purge(p_limit int default 100)
returns table (id bigint, bucket text, path text) language sql security definer set search_path = public
as $$
  update public.storage_purge_queue q set attempts = q.attempts + 1
   where q.id in (select x.id from public.storage_purge_queue x
                   where x.purged_at is null and x.attempts < 5 order by x.id limit least(p_limit, 500) for update skip locked)
  returning q.id, q.bucket, q.path
$$;

create or replace function public.complete_storage_purge(p_ids bigint[], p_error text default null)
returns void language sql security definer set search_path = public
as $$
  update public.storage_purge_queue
     set purged_at = case when p_error is null then now() end, last_error = left(p_error, 300)
   where id = any (p_ids)
$$;

-- -----------------------------------------------------------------------------
-- 5b. Client error log (crash and error monitoring without third-party SDKs)
-- -----------------------------------------------------------------------------
create table public.app_error_logs (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles (id) on delete set null,
  kind text not null check (kind in ('crash', 'error', 'unhandled_rejection', 'render', 'auth', 'network')),
  message text not null,
  stack text,
  route text,
  platform text,
  app_version text,
  created_at timestamptz not null default now()
);
create index app_error_logs_created_idx on public.app_error_logs (created_at desc);

-- Strips emails, phone numbers, JWTs and long tokens before anything is stored.
create or replace function public.scrub_log_text(p text, p_max int)
returns text language sql immutable
as $$
  select left(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(coalesce(p, ''), '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]', 'g'),
          'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '[jwt]', 'g'),
        '\+?[0-9][0-9 -]{8,}[0-9]', '[number]', 'g'),
      '[A-Za-z0-9_-]{32,}', '[token]', 'g'),
    p_max)
$$;

create or replace function public.log_app_error(
  p_kind text, p_message text, p_stack text default null, p_route text default null,
  p_platform text default null, p_app_version text default null)
returns void language plpgsql security definer set search_path = public
as $$
declare v_uid uuid := auth.uid();
begin
  if p_kind not in ('crash', 'error', 'unhandled_rejection', 'render', 'auth', 'network') then return; end if;
  -- Per-user and global caps keep a crash loop from flooding the table.
  if v_uid is not null and (select count(*) from public.app_error_logs
                             where user_id = v_uid and created_at > now() - interval '1 hour') >= 30 then return; end if;
  if (select count(*) from public.app_error_logs where created_at > now() - interval '1 hour') >= 2000 then return; end if;
  insert into public.app_error_logs (user_id, kind, message, stack, route, platform, app_version)
  values ((select id from public.profiles where id = v_uid), p_kind,
          public.scrub_log_text(p_message, 500), nullif(public.scrub_log_text(p_stack, 4000), ''),
          left(public.scrub_log_text(p_route, 200), 200), left(p_platform, 20), left(p_app_version, 20));
end;
$$;

-- Uptime check for monitors: POST /rest/v1/rpc/health with the publishable key.
create or replace function public.health()
returns jsonb language sql stable security definer set search_path = public
as $$ select jsonb_build_object('ok', true, 'time', now()) $$;

-- Operational summary for the dispatch dashboard.
create or replace function public.ops_health()
returns jsonb language plpgsql stable security definer set search_path = public
as $$
begin
  if not public.is_ops() then raise exception 'Not allowed'; end if;
  return jsonb_build_object(
    'errors_24h', (select count(*) from public.app_error_logs where created_at > now() - interval '24 hours'),
    'crashes_24h', (select count(*) from public.app_error_logs where kind in ('crash', 'render') and created_at > now() - interval '24 hours'),
    'push_sent_24h', (select count(*) from public.push_deliveries where status in ('sent', 'delivered') and created_at > now() - interval '24 hours'),
    'push_failed_24h', (select count(*) from public.push_deliveries where status in ('error', 'failed') and created_at > now() - interval '24 hours'),
    'push_backlog', (select count(*) from public.notifications where push_status in ('pending', 'sending', 'failed')),
    'push_devices', (select count(*) from public.push_tokens where disabled_at is null),
    'inspections_upcoming', (select count(*) from public.vehicle_inspection_appointments
                              where status = 'scheduled' and scheduled_for < now() + interval '7 days'),
    'reinspections_due', (select count(*) from public.vehicles
                           where is_current and status = 'approved' and next_inspection_due <= current_date + 7)
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- Row Level Security and privileges
-- -----------------------------------------------------------------------------
alter table public.push_tokens enable row level security;
alter table public.push_deliveries enable row level security;
alter table public.vehicle_document_history enable row level security;
alter table public.vehicle_inspection_appointments enable row level security;
alter table public.vehicle_inspection_evidence enable row level security;
alter table public.announcements enable row level security;
alter table public.account_deletions enable row level security;
alter table public.storage_purge_queue enable row level security;
alter table public.app_error_logs enable row level security;

revoke all on public.push_tokens, public.push_deliveries, public.vehicle_document_history,
              public.vehicle_inspection_appointments, public.vehicle_inspection_evidence, public.announcements,
              public.account_deletions, public.storage_purge_queue, public.app_error_logs from anon;
revoke insert, update, delete on public.push_tokens, public.push_deliveries, public.vehicle_document_history,
              public.vehicle_inspection_appointments, public.vehicle_inspection_evidence, public.announcements,
              public.account_deletions, public.storage_purge_queue, public.app_error_logs from authenticated;
-- Push state columns are internal; users only read their inbox content.
revoke select on public.account_deletions, public.storage_purge_queue from authenticated;

create policy push_tokens_select on public.push_tokens for select to authenticated using (user_id = auth.uid());
create policy push_deliveries_select on public.push_deliveries for select to authenticated using (public.is_ops());
create policy vehicle_document_history_select on public.vehicle_document_history for select to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_document_history.vehicle_id));
create policy vehicle_appointments_select on public.vehicle_inspection_appointments for select to authenticated
  using (exists (select 1 from public.vehicles v where v.id = vehicle_inspection_appointments.vehicle_id));
create policy vehicle_evidence_select on public.vehicle_inspection_evidence for select to authenticated using (public.is_ops());
create policy announcements_select on public.announcements for select to authenticated using (public.is_ops());
create policy app_error_logs_select on public.app_error_logs for select to authenticated using (public.is_ops());

-- Storage: dispatch uploads inspection evidence under inspections/<vehicle>/<inspection>/<file>.
create policy vehicle_files_ops_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'vehicle-files' and (storage.foldername(name))[1] = 'inspections' and public.is_ops());

-- Replaced documents are kept as history, so collectors may no longer delete them.
drop policy vehicle_files_delete on storage.objects;
create policy vehicle_files_delete on storage.objects for delete to authenticated
  using (
    bucket_id = 'vehicle-files'
    and (storage.foldername(name))[1] = auth.uid()::text
    and (storage.foldername(name))[3] = 'photos'
    and exists (
      select 1 from public.vehicles v
       where v.id::text = (storage.foldername(name))[2] and v.collector_id = auth.uid()
         and v.status in ('not_submitted', 'info_required', 'rejected')
    )
    and not exists (select 1 from public.vehicle_photos p where p.storage_path = name)
  );

-- Internal helpers: not callable from the app.
revoke all on function public.notify_user(uuid, text, text, text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.notify_ops(text, text, text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.collector_block_reason_internal(uuid) from public, anon, authenticated;
revoke all on function public.invoke_background_worker(text) from public, anon, authenticated;
revoke all on function public.scrub_log_text(text, int) from public, anon, authenticated;

-- Worker API: service role only.
revoke all on function public.claim_push_batch(int) from public, anon, authenticated;
revoke all on function public.complete_push(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.fail_push(uuid, text) from public, anon, authenticated;
revoke all on function public.push_receipts_due(int) from public, anon, authenticated;
revoke all on function public.record_push_receipts(jsonb) from public, anon, authenticated;
revoke all on function public.claim_storage_purge(int) from public, anon, authenticated;
revoke all on function public.complete_storage_purge(bigint[], text) from public, anon, authenticated;
grant execute on function public.claim_push_batch(int), public.complete_push(uuid, jsonb), public.fail_push(uuid, text),
  public.push_receipts_due(int), public.record_push_receipts(jsonb), public.claim_storage_purge(int),
  public.complete_storage_purge(bigint[], text), public.run_vehicle_compliance_checks(),
  public.send_scheduled_pickup_reminders() to service_role;

-- Signed-in only.
revoke all on function public.register_push_token(text, text, text, text) from public, anon;
revoke all on function public.unregister_push_token(text) from public, anon;
revoke all on function public.delete_my_account(text) from public, anon;
revoke all on function public.send_announcement(text, text, text, boolean) from public, anon;
revoke all on function public.ops_health() from public, anon;
revoke all on function public.send_scheduled_pickup_reminders() from public, anon;
grant execute on function public.register_push_token(text, text, text, text), public.unregister_push_token(text),
  public.delete_my_account(text), public.send_announcement(text, text, text, boolean), public.ops_health(),
  public.send_scheduled_pickup_reminders() to authenticated;
grant execute on function public.health() to anon, authenticated;
grant execute on function public.log_app_error(text, text, text, text, text, text) to anon, authenticated;

-- -----------------------------------------------------------------------------
-- Scheduled jobs (pg_cron). Safe to re-run; skipped when pg_cron is unavailable.
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('pickup-reminders', '*/15 * * * *', 'select public.send_scheduled_pickup_reminders()');
    perform cron.schedule('background-worker', '* * * * *', 'select public.invoke_background_worker(''all'')');
  end if;
end;
$$;
