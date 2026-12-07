// Supabase Edge Function: notify-new-inquiry
//
// Called only by the database (pg_net, from the R1.2 trigger and the 5-minute sweep)
// with the shared secret header x-lead-notify-secret. Deploy WITHOUT JWT
// verification (the shared secret is the authentication):
//   supabase functions deploy notify-new-inquiry --no-verify-jwt
//
// Secrets (Edge Function secrets, never in Git or frontend code):
//   LEAD_NOTIFY_SECRET   same value as Vault secret 'lead_notify_secret'
//   NOTIFY_RESEND_API_KEY  dedicated Resend key: Sending access, restricted to
//                          notifications.autobodysandiego.com. Deliberately NOT the
//                          generic RESEND_API_KEY name, so admin login email is untouched.
//   NOTIFY_TO            owner recipient, e.g. davidraymurillo@gmail.com (server-side only)
//   NOTIFY_FROM          optional; default "Auto Body Fix <leads@notifications.autobodysandiego.com>"
//   SITE_URL             optional; default https://autobodysandiego.com
// Provided automatically by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { classifyStatus, handle, isEmail, type Deps, type EmailPayload, type Lead, type Notification, type SendResult } from './core.ts';

const env = (k: string) => (Deno.env.get(k) ?? '').trim();

const SUPABASE_URL = env('SUPABASE_URL');
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const WEBHOOK_SECRET = env('LEAD_NOTIFY_SECRET');
const RESEND_API_KEY = env('NOTIFY_RESEND_API_KEY');
const NOTIFY_TO = env('NOTIFY_TO');
const NOTIFY_FROM = env('NOTIFY_FROM') || 'Auto Body Fix <leads@notifications.autobodysandiego.com>';
const SITE_URL = env('SITE_URL') || 'https://autobodysandiego.com';

const configured = Boolean(SUPABASE_URL && SERVICE_KEY && RESEND_API_KEY && isEmail(NOTIFY_TO));

const LEAD_COLUMNS = 'id, created_at, inquiry_type, contact_topic, name, phone, email, preferred_contact, ' +
  'vehicle_year, vehicle_make, vehicle_model, city, damage_type, pay_type, drivable, what_happened, photo_paths, source_url';

const db = configured
  ? createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

const deps: Deps = {
  async claim(notificationId, limit) {
    const { data, error } = await db!.rpc('r12_claim_lead_notifications', { p_notification_id: notificationId, p_limit: limit });
    if (error) throw new Error(`claim failed: ${error.message}`);
    return (data ?? []) as Notification[];
  },
  async getLead(leadId) {
    const { data, error } = await db!.from('leads').select(LEAD_COLUMNS).eq('id', leadId).maybeSingle();
    if (error) throw new Error(`lead read failed: ${error.message}`);
    return (data ?? null) as Lead | null;
  },
  async beginSend(id, claimToken, candidate) {
    const { data, error } = await db!.rpc('r12_begin_lead_notification_send', {
      p_id: id, p_claim_token: claimToken, p_payload: candidate,
    });
    if (error) throw new Error(`begin send failed: ${error.message}`);
    return (data ?? null) as EmailPayload | null;
  },
  async record(id, claimToken, a) {
    const { error: e } = await db!.rpc('r12_record_lead_notification', {
      p_id: id, p_claim_token: claimToken, p_outcome: a.outcome, p_provider_message_id: a.messageId,
      p_error: a.error, p_retry_seconds: a.retrySeconds, p_attempted: a.attempted, p_uncertain: a.uncertain,
    });
    // Not fatal: the row stays 'sending' and is reclaimed after 10 minutes; the stored
    // payload and idempotency key make the re-send a provider-side duplicate within 24 h,
    // and past 23 h the row is parked as needs_review instead of re-sent.
    if (e) console.error(`record failed for notification ${id}: ${e.message}`);
  },
  async send(payload, idempotencyKey): Promise<SendResult> {
    let res: Response;
    try {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      return { outcome: 'retry', uncertain: true, error: `network: ${err instanceof Error ? err.message : String(err)}` };
    }
    const body = await res.json().catch(() => ({}));
    const c = classifyStatus(res.status);
    if (c.outcome === 'accepted') return { outcome: 'accepted', messageId: typeof body?.id === 'string' ? body.id : null };
    const retryAfter = Number(res.headers.get('retry-after')) || undefined;
    return { outcome: c.outcome, uncertain: c.uncertain, error: `resend ${res.status}: ${body?.name ?? ''} ${body?.message ?? ''}`, retryAfterSeconds: retryAfter };
  },
};

Deno.serve((req) =>
  handle(req, { webhookSecret: WEBHOOK_SECRET, configured }, deps, {
    siteUrl: SITE_URL,
    sourceSite: 'AutoBodySanDiego.com',
    from: NOTIFY_FROM,
    to: NOTIFY_TO,
  })
);
