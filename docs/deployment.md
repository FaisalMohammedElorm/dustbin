# Deployment and production configuration

This is everything outside the code that must be set up before DustBin Africa can go to the stores. Items marked **Required** block a release.

## 1. Supabase (production project)

1. **Required: restore or create the project.** The URL in `.env.local` currently doesn't resolve (NXDOMAIN). Use separate Supabase projects for staging and production.
2. **Required: apply the migrations in order:** `npx supabase link --project-ref <ref>`, then `npx supabase db push`. The migrations only add or alter; no data is deleted.
   - `20261016000000_initial_schema.sql`
   - `20261208000000_vehicle_verification.sql`. This takes every existing collector offline until their vehicle is verified.
   - `20261215000000_production_readiness.sql`
3. **Required: enable extensions** (Database → Extensions): `pg_cron` and `pg_net`. Then re-run the last `do $$ … cron.schedule …` blocks of both 2026-12 migrations, or the whole migration in a fresh project. They schedule:
   - `vehicle-compliance-daily`, 05:00 UTC: document expiry, reminders 30/14/7/1 days before, inspection reminders, overdue re-inspections.
   - `pickup-reminders`, every 15 minutes.
   - `background-worker`, every minute: push retries, delivery receipts, file purge.
4. **Required: Auth settings** (Authentication):
   - Email provider on. Decide whether "Confirm email" is on; the app supports both.
   - **Reset Password template** must contain the code: `<p>Your DustBin Africa reset code is <strong>{{ .Token }}</strong>. It expires in 1 hour.</p>`
   - OTP expiry: 3600 s or less. Email OTP length: 6 (the app accepts 6–8).
   - **Custom SMTP** (Resend, Brevo, SendGrid, Mailgun…). The built-in sender only mails project team members and allows a few emails per hour.
   - Rate limits: keep the defaults or tighten them. Supabase enforces a cooldown of about 60 s per email for recovery requests; the app shows a matching 60 s resend timer.
   - Security notifications → "Password changed" email on. The app also creates an in-app/push security alert.
   - Password policy: minimum 8, with letters and digits. This matches the app's validation.
5. **Push worker (Edge Function):**
   ```bash
   npx supabase secrets set BACKGROUND_WORKER_SECRET=<long random string>
   # Only if "Enhanced push security" is enabled in your Expo account:
   npx supabase secrets set EXPO_ACCESS_TOKEN=<expo access token>
   npx supabase functions deploy background-worker --no-verify-jwt
   ```
   Then store the URL and secret in Vault so the database can wake the worker (SQL editor):
   ```sql
   select vault.create_secret('https://<ref>.supabase.co/functions/v1/background-worker', 'background_worker_url');
   select vault.create_secret('<same long random string>', 'background_worker_secret');
   ```
   Without these, notifications still appear in the in-app inbox, but no push is sent.
6. **Backups:** use the Pro plan for daily backups. Point-in-time recovery is recommended once there is real payment data. Test a restore into the staging project before launch.
7. **Never** put the service-role key in the app or in `EXPO_PUBLIC_*` variables. Only the publishable (anon) key goes in the app.

## 2. Expo / EAS

| Step | Command / place |
| --- | --- |
| **Required:** link the project (adds `extra.eas.projectId`, which push tokens need) | `npx eas-cli@latest init` |
| **Required:** environment variables per environment (development / preview / production) | expo.dev → Project → Environment variables: `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` |
| **Required:** Android push credentials | Firebase project → add the Android app `com.dustbinafrica.app` → create an FCM V1 service-account key → `npx eas-cli@latest credentials` → Android → Push notifications: FCM V1. |
| **Required:** iOS push credentials | Apple Developer account (paid). On the first `eas build -p ios`, answer *yes* to "Set up Push Notifications" so EAS creates the APNs key. |
| Signing | EAS manages the Android upload keystore and the iOS distribution certificate and provisioning profiles (`eas credentials`). Back up the keystore from expo.dev. |
| Builds | `npx eas-cli@latest build --profile production --platform all` (Android App Bundle + iOS IPA; build numbers auto-increment) |
| Internal testing | `--profile preview` (installable APK / ad-hoc iOS) |
| OTA updates | `npx eas-cli@latest update --channel production` (JavaScript and assets only; native changes need a new build) |

`expo-document-picker` and `expo-notifications` are native modules. **Existing builds and Expo Go cannot use them**; make a new development build.

**Bundle identifiers.** These are set to `com.dustbinafrica.app` for both platforms. They cannot change once the app is published, so confirm them before the first store upload.

## 3. Store requirements checklist

| Requirement | Status |
| --- | --- |
| App name, icon, adaptive and monochrome icons, splash | Present (`app.json`, `assets/images`) |
| Bundle ID / package | Set: `com.dustbinafrica.app` (confirm) |
| Version and build numbers | `version` 1.0.0; build numbers are managed remotely by EAS (`autoIncrement`) |
| Permission descriptions | Camera, photos, location (when in use), notifications. Microphone, background location and overlay are blocked. |
| In-app account deletion (Apple 5.1.1(v), Google Play) | Implemented: Profile → Delete account |
| Privacy policy URL (both stores) | **Missing:** publish the company's legal policy on a public URL. The in-app Privacy screen is a summary. |
| Terms of service | Plain-language in-app screen; legal terms still to be drafted |
| iOS export compliance | `ITSAppUsesNonExemptEncryption: false` (HTTPS only) |
| iOS privacy manifest | Expo SDK 58 modules ship their own privacy manifests. Review the aggregated manifest in the first EAS build log. |
| Google Play Data safety | Declare: name, email, phone, approximate and precise location, photos, crash logs, device ID (push token). All are encrypted in transit; users can request deletion. None is sold or shared for advertising. |
| Apple App Privacy labels | Same data types; "Data linked to you": contact info, location, photos, identifiers. No tracking. |
| Target API level (Play) | Expo SDK 58 targets the current required Android API level |
| Demo accounts for review | Create a customer and an approved collector in production, and give their credentials in App Review notes. **Do not seed them in migrations.** |
| Screenshots | Required for 6.7" and 6.5" iPhone and Play phone sizes. iPad is not needed (`supportsTablet: false`). |

## 4. Monitoring

- **JavaScript crashes and errors** go to `public.app_error_logs`. Emails, phone numbers and tokens are scrubbed; at most 30 reports per user per hour. Query the table, or call `select ops_health()` as an ops user.
- **Push delivery:** `push_deliveries` (tickets and receipts) and `notifications.push_status`. Devices that are no longer registered are disabled automatically.
- **Backend:** use Supabase Dashboard → Logs (API, Postgres, Auth, Edge Functions) and Reports (API performance).
- **Uptime:** `POST https://<ref>.supabase.co/rest/v1/rpc/health` with the publishable key, run by any uptime monitor.
- **Recommended before scale:** Sentry (`@sentry/react-native` plus its Expo config plugin) for native crashes and performance traces. It needs a Sentry DSN and auth token.

## 5. Release procedure

1. Merge to `main`, then run `npm run typecheck && npm run lint && npm test && npm run test:db`.
2. Apply migrations to **staging**. Build `--profile preview` against staging and run the manual smoke tests in [testing.md](testing.md) on a real Android phone and a real iPhone.
3. Apply migrations to **production** (backup first).
4. Run `eas build --profile production --platform all`, then `eas submit` to the TestFlight and Play internal tracks.
5. Promote to production after review. Ship later JavaScript fixes with `eas update --channel production`.
