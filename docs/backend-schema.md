# Backend schema

Source of truth: the files in [`supabase/migrations/`](../supabase/migrations/), applied in order. Vehicle verification and the removal of customer pricing are in [`20261208000000_vehicle_verification.sql`](../supabase/migrations/20261208000000_vehicle_verification.sql). RLS is enabled on every table.

## Tables

| Table | Purpose | Client access |
| --- | --- | --- |
| `profiles` | User, role (`customer`, `collector`, `ops`, `partner`), name, Ghana phone (E.164), notification preferences | Read own, plus counterparts on shared jobs and partners. Update own name, phone, organisation and preferences only (column grants). Insert via `register_profile()`. |
| `collector_profiles` | Account `status`, service area, `is_available`, and a copy of the approved vehicle's type and plate | Read own; customers read their assigned collector's; dispatch reads all. Writes via functions only. |
| `vehicles` | One current vehicle per collector (`is_current`), details, verification `status` (`not_submitted`, `pending_verification`, `under_review`, `info_required`, `approved`, `rejected`, `suspended`, `expired`), `status_reason`, `physical_inspection_required`, timestamps | Collector reads own; dispatch reads all. Writes via functions only. |
| `vehicle_photos` | One row per required angle (front, rear, left/right side, interior, waste compartment, number plate) → storage path, size | As `vehicles` |
| `vehicle_documents` | Registration, insurance, roadworthiness → storage path, number, `expires_on`, reminder stage, and a `pending_*` renewal awaiting review | As `vehicles` |
| `vehicle_inspections` | Condition checklist results (jsonb), `passed`, method (`remote`/`physical`), location, notes, inspector | Dispatch only |
| `vehicle_verification_events` | Append-only audit trail of every vehicle action (updates blocked by trigger) | Collector reads own; dispatch reads all |
| `service_categories` | Basic/Premium/Advanced/Industrial: allowed vehicles, localities, quote-only. The legacy price columns stay in the table but are **not granted** to app users. | Read (non-price columns) |
| `waste_categories`, `localities`, `platform_settings` | Business configuration | Read |
| `jobs` | Pickup requests (status, final amount, location, timestamps per step). New requests store no estimate; historical estimates are kept. | Read own (customer), assigned (collector), all (dispatch). **No direct writes.** |
| `job_events` | Audit trail of every transition (actor, note, optional lat/lng) | Read where the job is readable |
| `job_declines` | Collectors who passed on an open job | Read own |
| `pickup_photos` | Photo records (`customer`, `before`, `after`) → storage path | Read where the job is readable |
| `payments` | Payment records with status `pending`, `successful`, `failed`, `refund_pending`, `refunded` | Read where the job is readable |
| `collector_payouts` | Payouts recorded by dispatch (`pending`, `paid`) | Read own / dispatch |
| `notifications` | In-app inbox, created by triggers and vehicle functions (`job_id` or `vehicle_id`) | Read own; mark read via function |
| `support_tickets` | Complaints and support requests | Insert/read own; dispatch reads all |
| `saved_addresses` | Customer address book | Full CRUD on own |
| `dropoffs` | Recyclables delivered by collectors to partners | Insert (verified collector); read own / partner / dispatch |

## Job state machine

| From → To | Who | Function | Guard |
| --- | --- | --- | --- |
| *(new)* → `pending` | customer | `create_pickup_request` | Active category, served locality, idempotent `client_request_id` |
| `pending` → `accepted` | approved, online collector whose current vehicle is approved, unexpired and compatible | `claim_job` | Atomic conditional `UPDATE … WHERE status='pending' AND collector_id IS NULL`, so only one collector can win |
| `pending`/`assigned`/`accepted`/`failed` → `assigned` | dispatch | `assign_job` | Collector can operate (approved account and vehicle) and vehicle allowed for the service |
| `assigned` → `accepted` | assigned collector | `accept_assignment` | Collector can operate |
| `assigned` → `pending` | assigned collector | `decline_job` | Also hides the job from that collector |
| `accepted` → `en_route` → `arrived` → `collecting` → `completed` | assigned collector | `advance_job` | One step at a time. `collecting` needs a before photo (configurable); `completed` needs an after photo. Location is optional evidence. |
| active → `failed` | assigned collector | `report_problem` | Reason required |
| `failed` → `pending` | dispatch | `reopen_job` | |
| `pending`/`assigned`/`accepted` → `cancelled` | customer | `cancel_job` | |
| non-terminal → `cancelled` | dispatch | `cancel_job` | |

Other functions:

- `reschedule_job` and `rate_job` (customer).
- `set_final_amount`, `record_payment`, `update_payment_status`, `create_payout`, `mark_payout_paid`, `set_collector_status`, `update_ticket_status` (dispatch; `record_payment` also for the assigned collector).
- `available_jobs`, `collector_stats`, `set_availability`, `update_service_area` (collector). `update_collector_details` now rejects vehicle changes, which must go through a new application.

## Vehicle verification

A collector can go online, see open jobs, claim, accept or be assigned work, or start a trip (`en_route`) only when `collector_can_operate(uid)` is true: the account is `approved` **and** the current vehicle is `approved` with no expired required document. `collector_block_reason(uid)` returns the user-facing reason. Every gate is in SQL, so calling the API directly gives the same result as the app.

| From → To | Who | Function | Guard |
| --- | --- | --- | --- |
| *(new)* → `not_submitted` | collector | `start_vehicle_application(type)` / `register_profile` | Starting a replacement retires the current vehicle and takes the collector offline |
| `not_submitted`/`info_required`/`rejected` (editable) | collector | `save_vehicle_details`, `register_vehicle_photo`, `register_vehicle_document` | Path must be inside the collector's folder; photo ≥ 480 px; documents need a future expiry where applicable |
| editable → `pending_verification` | collector | `submit_vehicle_application` | All requirements met; plate not used by another collector's current vehicle. Trucks are flagged for physical inspection. |
| `pending_verification` → `under_review` | dispatch | `start_vehicle_review` | |
| pending/under review → `info_required` | dispatch | `request_vehicle_info` | Reason required |
| any review state | dispatch | `record_vehicle_inspection`, `set_vehicle_physical_inspection` | Every checklist item answered; `passed` only if all are true |
| pending/under review → `approved` | dispatch | `approve_vehicle` | A passing inspection recorded after the latest submission (a physical one if flagged), nothing missing |
| pending/under review → `rejected` | dispatch | `reject_vehicle` | Reason required |
| `approved` → `suspended` → `approved` | dispatch | `suspend_vehicle`, `reinstate_vehicle` | Suspension takes the collector offline and releases accepted/assigned jobs to the pool |
| `approved`/`suspended` → `rejected` | dispatch | `revoke_vehicle` | Reason required |
| `approved` → `expired` | system | `run_vehicle_compliance_checks` | A required document is past its expiry date. Also sends reminders 30 and 7 days before. Runs daily via pg_cron when available, and whenever the collector hub or dispatch queue opens. |
| renewal | collector → dispatch | `register_vehicle_document` (held as pending) → `review_document_renewal` | Accepting a renewal of an expired vehicle's last expired document restores `approved` |

Every action writes a `vehicle_verification_events` row and notifies the collector and, where relevant, dispatch. On migration, existing collectors received a `not_submitted` vehicle and a notification, and were set offline.
- `register_profile`, `mark_notifications_read`, `add_pickup_photo`, `confirm_dropoff`.

## Privacy rules

- Open jobs reach collectors only through `available_jobs()`. It returns area-level data: locality, coordinates rounded to about 1 km, service and timing (no price, estimate or payment details). Street address, notes and customer identity become visible only once the job is the collector's.
- Notification bodies carry only the job reference and status, never addresses or names, so they're safe to mirror into push previews later.

## Storage

The private bucket `pickup-photos` (5 MB, JPEG/PNG/WebP) uses the path `<job_id>/<kind>/<file>`. The upload policy allows customers to upload `customer` photos to their own open jobs. The assigned collector can upload `before` photos while `arrived` and `after` photos while `collecting`. Reads are limited to the job's customer, collector and dispatch, through signed URLs that expire after 1 hour.

The private bucket `vehicle-files` (10 MB, JPEG/PDF) uses the path `<collector_id>/<vehicle_id>/<photos|documents>/<kind>/<file>`. Collectors can upload and read only inside their own folder, and only for their current vehicle; dispatch can read everything. Files are opened through short-lived signed URLs.
