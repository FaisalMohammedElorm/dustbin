# API contracts

The app talks to Supabase through `src/services/*`. Reads use PostgREST (RLS-filtered). **All writes that change job, payment or verification state are Postgres functions** called with `supabase.rpc(name, args)`. Errors raised in SQL (`raise exception '…'`) are written for users and shown as-is.

## Customer

| Service function | RPC / table | Args → result |
| --- | --- | --- |
| `createPickupRequest` | `create_pickup_request` | `p_client_request_id uuid, p_waste_category, p_service_category, p_locality_code, p_address, p_landmark, p_latitude, p_longitude, p_notes, p_scheduled_for` → `jobs` row. No price or payment choice is taken; `p_payment_method` still exists for older app builds and defaults to `cash`. Retrying with the same id returns the same job. |
| `uploadPickupPhoto(job,'customer',photo)` | Storage `pickup-photos`, then `add_pickup_photo` | Compresses to JPEG (max 1600 px), uploads, registers → `pickup_photos` row |
| `cancelJob` | `cancel_job(p_job_id, p_reason)` | → `jobs` |
| `rescheduleJob` | `reschedule_job(p_job_id, p_scheduled_for)` | → `jobs` |
| `rateJob` | `rate_job(p_job_id, p_rating, p_comment)` | → `jobs` |

## Collector

| Service function | RPC | Notes |
| --- | --- | --- |
| `fetchAvailableJobs` | `available_jobs()` | Area-level `OpenJob[]` with no price, estimate or payment fields; empty unless the caller can operate and is online |
| `claimJob` | `claim_job(p_job_id)` | Atomic; the losing caller gets "This job has already been taken" |
| `acceptAssignment` / `declineJob` | `accept_assignment`, `decline_job(p_job_id, p_reason)` | |
| `advanceJob(job, to, coords?)` | `advance_job(p_job_id, p_to, p_lat, p_lng)` | `to` ∈ `en_route`, `arrived`, `collecting`, `completed` |
| `uploadPickupPhoto(job,'before'|'after',photo)` | Storage, then `add_pickup_photo` | |
| `recordPayment` | `record_payment(p_job_id, p_amount, p_method, p_notes)` | Cash or Mobile Money received directly; status `successful`, provider `manual` |
| `reportProblem` | `report_problem(p_job_id, p_reason)` | → `failed` |
| `setAvailability` / `updateServiceArea` | `set_availability`, `update_service_area` | Going online fails with the block reason unless the account and vehicle are approved |
| `fetchCollectorStats` | `collector_stats(p_collector_id?)` | Totals, today, rating, payouts paid/pending |

## Collector: vehicle verification (`src/services/vehicles.ts`)

| Service function | RPC / storage | Notes |
| --- | --- | --- |
| `fetchMyVehicle` | `vehicles` + photos + documents | Current vehicle, RLS-filtered |
| `startVehicleApplication(type)` | `start_vehicle_application` | Returns the existing draft, or retires the current vehicle and starts a new one |
| `saveVehicleDetails` | `save_vehicle_details` | Make, model, registration, year, colour; registration normalised and pattern-checked |
| `uploadVehiclePhoto(vehicle, kind, photo, onProgress)` | Storage `vehicle-files`, then `register_vehicle_photo` | JPEG compressed to 1600 px; XHR upload with progress; replaced file removed |
| `uploadVehicleDocument(vehicle, kind, file, {number, expiresOn}, onProgress)` | Storage, then `register_vehicle_document` | PDF or image (converted to JPEG). On an approved vehicle it is stored as a pending renewal. |
| `submitVehicleApplication` | `submit_vehicle_application` | Fails with a list of what is missing |
| `runComplianceChecks` | `run_vehicle_compliance_checks` | Own vehicle only for collectors |

## Dispatch: vehicle review

`fetchVehicleQueue`, `fetchVehicleForReview`, `fetchVehicleEvents`, `fetchVehicleInspections`, `signedVehicleUrls`; RPCs `start_vehicle_review`, `request_vehicle_info(p_vehicle_id, p_reason)`, `set_vehicle_physical_inspection`, `record_vehicle_inspection(p_vehicle_id, p_method, p_checklist, p_location, p_notes)`, `approve_vehicle(p_vehicle_id, p_note)`, `reject_vehicle`, `suspend_vehicle`, `reinstate_vehicle`, `revoke_vehicle` (reason required), `review_document_renewal(p_vehicle_id, p_kind, p_accept, p_reason)`. All raise `Only dispatch can …` for other roles.

## Dispatch

`assign_job`, `reopen_job`, `set_final_amount`, `record_payment`, `update_payment_status` (allowed: pending→successful/failed, successful→refund_pending, refund_pending→refunded/successful), `create_payout`, `mark_payout_paid`, `set_collector_status`, `update_ticket_status`.

## Payment gateway integration point (not implemented)

When a provider is chosen (for example Paystack or Hubtel):

1. **App → Edge Function `payments-initiate`** `{ jobId }`. The function validates the caller and job, inserts a `payments` row with `status='pending'` and `provider='<name>'`, creates the provider transaction with the secret key, and returns a checkout URL or reference.
2. **App** opens the provider checkout (in-app browser) or a MoMo prompt. It never collects PINs.
3. **Provider → Edge Function `payments-webhook`** verifies the signature, then updates `payments.status` (`successful`/`failed`) with the service role.
4. The app sees the change through Realtime on `payments`. A client-side "success" screen is never treated as proof.

## Push notifications (implemented)

| Piece | Where |
| --- | --- |
| Device registration | `register_push_token(p_token, p_platform, p_device_name, p_app_version)` and `unregister_push_token(p_token)`. A token moves to whoever signed in on the device last; there is a limit of 10 active devices per account. |
| Client | `src/features/notifications/push.ts`: permission at a chosen moment (Notification preferences toggle), Android channel, token rotation, foreground display, tap deep links (warm and cold start), and unregister on sign-out and account deletion. |
| Queue | Every row in `notifications` gets `push_status` (`pending` only when the user has a device). The statement trigger calls `invoke_background_worker('push')` through pg_net. |
| Worker | Edge Function `supabase/functions/background-worker`. It calls `claim_push_batch`, sends via the Expo Push API (100 per request), then calls `complete_push` / `fail_push` (backoff 1/4/9/16 minutes, 5 attempts, 24 h expiry). After 15 minutes it calls `push_receipts_due` and `record_push_receipts`, and `DeviceNotRegistered` disables the token. Service role only. |
| Payload | `title`, `body` (no personal details), and `data: { notificationId, jobId, vehicleId, category }`, used for routing only. |

Setup steps are in [deployment.md](deployment.md).

## Account, security and operations RPCs

| RPC | Who | Notes |
| --- | --- | --- |
| `delete_my_account(p_confirmation 'DELETE')` | customer, collector, partner | Blocked while pickups are open. Anonymises the profile, deletes addresses, devices, notifications and vehicle records, queues vehicle files for deletion, disables sign-in and revokes sessions. Financial records are kept without the name. |
| `send_announcement(p_title, p_body, p_audience, p_important)` | ops | Audience: all, customer, collector or partner. Respects `notify_announcements` unless important. At most 5 per hour. |
| `schedule_vehicle_inspection`, `cancel_vehicle_inspection`, `set_vehicle_reinspection`, `add_inspection_evidence` | ops | Physical inspection bookings, periodic re-inspection deadline, inspector photos/PDFs (`vehicle-files/inspections/<vehicle>/<inspection>/…`) |
| `record_vehicle_inspection(…, p_next_due)` | ops | Also allowed on approved/suspended vehicles (periodic). A failed periodic inspection suspends the vehicle. |
| `send_scheduled_pickup_reminders()` | ops / scheduler | About an hour before scheduled pickups |
| `log_app_error(kind, message, stack, route, platform, version)` | anyone | Scrubbed and rate-limited client error log |
| `health()` / `ops_health()` | anyone / ops | Uptime check; push, error and inspection counters |
