// Supabase Edge Function: background-worker
//
// Delivers queued notifications as push messages through the Expo Push API,
// checks delivery receipts (disabling uninstalled devices), and deletes files
// queued for removal when accounts are deleted.
//
// Invoked by:
//   * the notifications insert trigger (immediate delivery) and
//   * pg_cron every minute (retries, receipts, purge)
// through public.invoke_background_worker(), which posts { task } with
// `Authorization: Bearer <BACKGROUND_WORKER_SECRET>`.
//
// Secrets (supabase secrets set …):
//   BACKGROUND_WORKER_SECRET  shared secret, also stored in Vault as background_worker_secret
//   EXPO_ACCESS_TOKEN         optional; required if "enhanced push security" is on in Expo
// Provided automatically: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
//
// Deploy: supabase functions deploy background-worker --no-verify-jwt

import { createClient } from 'npm:@supabase/supabase-js@2';

const EXPO_SEND = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS = 'https://exp.host/--/api/v2/push/getReceipts';
const TIME_BUDGET_MS = 40_000;

type Claimed = {
  notification_id: string;
  user_id: string;
  title: string;
  body: string;
  category: string;
  job_id: string | null;
  vehicle_id: string | null;
  tokens: string[];
  unread: number;
};
type Ticket = { status: 'ok'; id: string } | { status: 'error'; message: string; details?: { error?: string } };

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function expoHeaders() {
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' };
  const token = Deno.env.get('EXPO_ACCESS_TOKEN');
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function deliverPush(deadline: number) {
  let sent = 0;
  while (Date.now() < deadline) {
    const { data, error } = await supabase.rpc('claim_push_batch', { p_limit: 100 });
    if (error) throw new Error(`claim_push_batch: ${error.message}`);
    const batch = (data ?? []) as Claimed[];
    if (!batch.length) break;

    // One Expo message per device; Expo accepts up to 100 per request.
    const messages = batch.flatMap((n) =>
      n.tokens.map((to) => ({
        n,
        msg: {
          to,
          title: n.title,
          body: n.body,
          sound: 'default',
          badge: n.unread,
          channelId: 'default',
          priority: 'high',
          ttl: 60 * 60 * 24,
          // Routing data only; no personal details.
          data: { notificationId: n.notification_id, jobId: n.job_id, vehicleId: n.vehicle_id, category: n.category },
        },
      })),
    );
    const results = new Map<string, unknown[]>();
    for (const n of batch) results.set(n.notification_id, []);

    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      try {
        const res = await fetch(EXPO_SEND, { method: 'POST', headers: expoHeaders(), body: JSON.stringify(chunk.map((c) => c.msg)) });
        if (!res.ok) throw new Error(`Expo push HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const tickets = ((await res.json()) as { data: Ticket[] }).data ?? [];
        chunk.forEach((c, idx) => {
          const t = tickets[idx];
          results.get(c.n.notification_id)!.push(
            t?.status === 'ok'
              ? { token: c.msg.to, status: 'ok', id: t.id }
              : { token: c.msg.to, status: 'error', error: t?.details?.error ?? null, message: t?.message ?? 'No ticket' },
          );
        });
      } catch (e) {
        // Whole request failed: hand these notifications back for retry.
        const failed = new Set(chunk.map((c) => c.n.notification_id));
        for (const id of failed) {
          results.delete(id);
          await supabase.rpc('fail_push', { p_notification_id: id, p_error: String(e).slice(0, 300) });
        }
      }
    }
    for (const [id, r] of results) {
      const { error: completeError } = await supabase.rpc('complete_push', { p_notification_id: id, p_results: r });
      if (completeError) console.error('complete_push', id, completeError.message);
      else sent++;
    }
  }
  return sent;
}

async function checkReceipts() {
  const { data, error } = await supabase.rpc('push_receipts_due', { p_limit: 1000 });
  if (error) throw new Error(`push_receipts_due: ${error.message}`);
  const ids = ((data ?? []) as { ticket_id: string }[]).map((r) => r.ticket_id);
  if (!ids.length) return 0;
  const res = await fetch(EXPO_RECEIPTS, { method: 'POST', headers: expoHeaders(), body: JSON.stringify({ ids }) });
  if (!res.ok) throw new Error(`Expo receipts HTTP ${res.status}`);
  const receipts = ((await res.json()) as { data: Record<string, unknown> }).data ?? {};
  const { error: recordError } = await supabase.rpc('record_push_receipts', { p_receipts: receipts });
  if (recordError) throw new Error(`record_push_receipts: ${recordError.message}`);
  return Object.keys(receipts).length;
}

async function purgeStorage() {
  const { data, error } = await supabase.rpc('claim_storage_purge', { p_limit: 100 });
  if (error) throw new Error(`claim_storage_purge: ${error.message}`);
  const rows = (data ?? []) as { id: number; bucket: string; path: string }[];
  const byBucket = new Map<string, { id: number; path: string }[]>();
  for (const r of rows) byBucket.set(r.bucket, [...(byBucket.get(r.bucket) ?? []), r]);
  for (const [bucket, items] of byBucket) {
    const { error: removeError } = await supabase.storage.from(bucket).remove(items.map((i) => i.path));
    await supabase.rpc('complete_storage_purge', { p_ids: items.map((i) => i.id), p_error: removeError?.message ?? null });
  }
  return rows.length;
}

Deno.serve(async (req) => {
  const secret = Deno.env.get('BACKGROUND_WORKER_SECRET') ?? '';
  const auth = req.headers.get('Authorization') ?? '';
  if (!secret || !timingSafeEqual(auth, `Bearer ${secret}`)) return new Response('Unauthorized', { status: 401 });

  const { task = 'all' } = (await req.json().catch(() => ({}))) as { task?: string };
  const deadline = Date.now() + TIME_BUDGET_MS;
  const summary: Record<string, number | string> = {};
  const run = async (name: string, fn: () => Promise<number>) => {
    try {
      summary[name] = await fn();
    } catch (e) {
      summary[name] = `error: ${String(e).slice(0, 200)}`;
      console.error(name, e);
    }
  };

  await run('push', () => deliverPush(deadline));
  if (task === 'all' || task === 'receipts') await run('receipts', checkReceipts);
  if (task === 'all' || task === 'purge') await run('purge', purgeStorage);

  return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
});
