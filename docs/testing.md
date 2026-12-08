# Testing

| Command | What it covers |
| --- | --- |
| `npm test` | Jest (`jest-expo` preset). Unit tests for the domain rules and validation in `src/**/__tests__`: status transitions and available actions per role, money formatting, service availability by locality, vehicle requirements per type, missing-requirement lists, operate/blocked messages for every vehicle status, document expiry states, date and registration parsing, photo validation (size, type, EXIF age), Ghana phone normalisation, scheduling windows, distances, payment-status summaries, and every Zod form schema. |
| `npm run test:db` | Database integration test (`supabase/tests/workflow.test.mjs`). Applies the real migration to PGlite (Postgres in WASM) with a Supabase shim, then acts as six users to verify registration rules, idempotent requests, RLS isolation, collector verification gating, the atomic claim race, step-by-step transitions with photo requirements, payments, ratings, stats, notifications, assignment/decline/failure/reopen/cancel, quote-only services, storage upload/read policies, absence of customer pricing (column grants, `available_jobs` shape), and the full vehicle verification lifecycle: requirements per type, duplicate plates, bypass attempts by direct RPC/table/storage calls, ops-only actions, checklist and physical inspection rules, approval, suspension with job release, revocation, expiry, reminders, document renewal and vehicle replacement. |
| (both suites above) | Also cover password strength rules, auth error wording (no account enumeration), change-password validation, overdue re-inspection blocking, push token registration/rotation/privacy, the push queue (claim, success, retry backoff, receipts, uninstalled devices), notification events (request received, new-job alerts only to eligible online collectors, problem/complaint/registration alerts to dispatch, ticket updates, scheduled reminders, password-change security alert, announcements and opt-outs), 30/14/7/1-day document reminders, document history, inspection booking/reminders/evidence, periodic and failed re-inspections, open-pickup limits, account deletion (customer and collector) and error-log scrubbing/rate limits. |
| `npx tsc --noEmit` | Strict typecheck, including typed routes. Run `npx expo start` once after adding routes to regenerate `.expo/types`. |
| `npx expo lint` | ESLint (`eslint-config-expo`) including React Compiler rules |
| `npx expo-doctor` | Dependency and config checks |
| `npx expo export --platform android` | Confirms the app bundles |

## Not yet covered

- **Push delivery on real devices.** This needs FCM/APNs credentials, an EAS project ID and a development build (see deployment.md). The server queue and worker logic are tested; the Expo API call itself is not.
- **Password reset email delivery.** This needs the Supabase project restored and SMTP configured. The flow is unit-tested only.

- **Component and screen tests** (React Native Testing Library). Add these for the wizard and collector workflow once the UI settles.
- **End-to-end tests** against a real Supabase project (Maestro is recommended for Expo). The DB test covers server rules, but not network, Realtime or Storage behaviour on a device.
- **Visual review on physical iOS and Android devices**, especially small screens (iPhone SE, 5-inch Android) and large font sizes.

## Manual smoke test (with a configured backend)

1. Sign up as a customer, complete the profile, and request a Basic pickup with a photo. You should see the confirmation and reference.
2. Sign up a second account as a collector (tricycle). Complete Vehicle verification (details, 7 photos, 3 documents) and submit. Try to go online: it must be refused. Make the first dispatch user ops (see setup.md); in Vehicles, start review, record a passing checklist, approve the vehicle, and verify the collector account.
3. As the collector: go online, accept the job, then go through en route → arrived → before photo → collecting → after photo → complete → record cash payment.
4. As the customer, watch the tracking timeline update live. Rate the job and open the receipt.
5. On a third device, try to accept the same job as another collector. It must fail with "already been taken".
