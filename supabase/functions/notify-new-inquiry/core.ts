// notify-new-inquiry — provider-independent core logic.
// No Deno or npm imports here, so it runs unchanged in Deno (Edge Function) and in
// Node (local mocked tests). index.ts wires it to Supabase and Resend.

export interface Lead {
  id: string;
  created_at: string;
  inquiry_type?: string | null;
  contact_topic?: string | null;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  preferred_contact?: string | null;
  vehicle_year?: string | null;
  vehicle_make?: string | null;
  vehicle_model?: string | null;
  city?: string | null;
  damage_type?: string | null;
  pay_type?: string | null;
  drivable?: string | null;
  what_happened?: string | null;
  photo_paths?: string[] | null;
  source_url?: string | null;
}

export interface Notification {
  id: number;
  lead_id: string;
  kind: string;
  idempotency_key: string;
  attempts: number;
  max_attempts: number;
  claim_token: string;
  payload?: EmailPayload | null;
}

/** Exactly what is POSTed to the provider. Stored once, then reused verbatim. */
export interface EmailPayload {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  tags: Array<{ name: string; value: string }>;
}

export interface EmailMessage {
  subject: string;
  html: string;
  text: string;
}

export type Outcome = 'accepted' | 'retry' | 'defer' | 'permanent';

export type SendResult =
  | { outcome: 'accepted'; messageId: string | null }
  | { outcome: 'retry' | 'defer' | 'permanent'; error: string; retryAfterSeconds?: number; uncertain: boolean };

export interface RecordArgs {
  outcome: Outcome;
  messageId: string | null;
  error: string | null;
  retrySeconds: number;
  /** begin_send ran for this claim (the provider was contacted). */
  attempted: boolean;
  /** The provider's answer does not exclude acceptance (timeout, network, 5xx, 409). */
  uncertain: boolean;
}

export interface Deps {
  claim(notificationId: number | null, limit: number): Promise<Notification[]>;
  getLead(leadId: string): Promise<Lead | null>;
  /** Stores the payload if none is stored; returns the STORED payload, or null = do not send. */
  beginSend(id: number, claimToken: string, candidate: EmailPayload): Promise<EmailPayload | null>;
  record(id: number, claimToken: string, args: RecordArgs): Promise<void>;
  send(payload: EmailPayload, idempotencyKey: string): Promise<SendResult>;
}

export interface Config {
  siteUrl: string;
  sourceSite: string;
  from: string;
  to: string;
}

const DAMAGE: Record<string, string> = {
  bumper: 'Bumper damage', paint: 'Paint damage', collision: 'Collision damage',
  insurance: 'Accident / insurance help', not_sure: 'Not sure',
};
const PAY: Record<string, string> = { customer_pay: 'Customer-pay', insurance: 'Insurance claim', not_sure: 'Not sure yet' };
const CONTACT: Record<string, string> = { text: 'Text', call: 'Call', email: 'Email' };
const DRIVABLE: Record<string, string> = { yes: 'Yes', no: 'No', not_sure: 'Not sure' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

/** Backoff after attempt n (1-based): 1 min, 5 min, 15 min, 1 h, 3 h. */
export const RETRY_SCHEDULE_SECONDS = [60, 300, 900, 3600, 10800];

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);
}

/** Strips control characters (keeps newlines/tabs) and trims to a sane length. */
export function clean(value: unknown, max = 5000): string {
  // deno-lint-ignore no-control-regex
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

export function isEmail(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 254 && EMAIL_RE.test(value);
}

export function label(map: Record<string, string>, value: unknown): string {
  const v = clean(value, 100);
  return v ? (map[v] ?? v) : '';
}

export function formatPacific(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return clean(iso, 64);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(d);
}

/**
 * Builds the owner notification. Deterministic for a given lead (no "now"). Retries do not
 * rebuild it: the first built payload is stored and reused (see processNotifications).
 * Photos are referenced by count only: no storage paths or URLs.
 */
export function buildEmail(lead: Lead, cfg: Config): EmailMessage {
  const isContact = lead.inquiry_type === 'contact';
  const subject = isContact ? 'New Contact Message | Auto Body Fix' : 'New Repair Inquiry | Auto Body Fix';
  const heading = isContact ? 'New general contact message' : 'New repair estimate request';
  const adminUrl = UUID_RE.test(lead.id)
    ? `${cfg.siteUrl.replace(/\/+$/, '')}/admin/lead?id=${lead.id}`
    : `${cfg.siteUrl.replace(/\/+$/, '')}/admin/`;
  const photos = Array.isArray(lead.photo_paths) ? lead.photo_paths.length : 0;
  const vehicle = [lead.vehicle_year, lead.vehicle_make, lead.vehicle_model].map((v) => clean(v, 60)).filter(Boolean).join(' ');
  const phone = clean(lead.phone, 40);
  const email = clean(lead.email, 254);
  const message = clean(lead.what_happened, 5000);

  const rows: Array<[string, string]> = [
    ['Inquiry type', isContact ? 'General contact' : 'Repair estimate'],
    ['Name', clean(lead.name, 200)],
    ['Phone', phone],
    ['Email', email],
    ['Preferred contact', label(CONTACT, lead.preferred_contact)],
  ];
  if (isContact) {
    rows.push(['Topic', clean(lead.contact_topic, 80)]);
  } else {
    rows.push(
      ['Vehicle', vehicle],
      ['City', clean(lead.city, 100)],
      ['Damage category', label(DAMAGE, lead.damage_type)],
      ['Payment / insurance', label(PAY, lead.pay_type)],
      ['Drivable', label(DRIVABLE, lead.drivable)],
      ['Photos uploaded', String(photos)],
    );
  }
  rows.push(
    ['Submitted', formatPacific(lead.created_at)],
    ['Source', `${cfg.sourceSite}${clean(lead.source_url, 200)}`],
  );

  const messageLabel = isContact ? 'Message' : 'Damage description';
  const shown = rows.filter(([, v]) => v !== '');

  const text = [
    heading.toUpperCase(),
    '',
    ...shown.map(([k, v]) => `${k}: ${v}`),
    '',
    `${messageLabel}:`,
    message || '(none provided)',
    '',
    `Open in the admin dashboard (sign-in required): ${adminUrl}`,
    isContact ? '' : 'Photos are private and can be viewed from the dashboard.',
    '',
    `Automatic notification from ${cfg.sourceSite}. Do not reply to this email; contact the customer directly.`,
  ].filter((line, i, all) => !(line === '' && all[i - 1] === '')).join('\n');

  const tr = shown.map(([k, v]) => {
    let cell = escapeHtml(v);
    if (k === 'Phone' && v) cell = `<a href="tel:${escapeHtml(v.replace(/[^\d+]/g, ''))}" style="color:#0a66c2;">${cell}</a>`;
    if (k === 'Email' && isEmail(v)) cell = `<a href="mailto:${escapeHtml(v)}" style="color:#0a66c2;">${cell}</a>`;
    return `<tr><td style="padding:6px 12px 6px 0;color:#555;font-size:14px;vertical-align:top;white-space:nowrap;">${escapeHtml(k)}</td>` +
      `<td style="padding:6px 0;color:#111;font-size:14px;vertical-align:top;">${cell}</td></tr>`;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>` +
    `<body style="margin:0;padding:24px 12px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dde1e6;border-radius:6px;">` +
    `<tr><td style="padding:20px 24px;border-bottom:3px solid #009dff;">` +
    `<p style="margin:0;font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#009dff;font-weight:bold;">Auto Body Fix</p>` +
    `<h1 style="margin:6px 0 0;font-size:20px;color:#111;">${escapeHtml(heading)}</h1></td></tr>` +
    `<tr><td style="padding:16px 24px;"><table role="presentation" cellspacing="0" cellpadding="0">${tr}</table></td></tr>` +
    `<tr><td style="padding:0 24px 16px;"><p style="margin:0 0 6px;font-size:13px;color:#555;font-weight:bold;">${escapeHtml(messageLabel)}</p>` +
    `<div style="white-space:pre-wrap;font-size:14px;line-height:1.5;color:#111;background:#f7f8fa;border:1px solid #e3e6ea;border-radius:4px;padding:12px;">${message ? escapeHtml(message) : '<em style="color:#777;">None provided</em>'}</div></td></tr>` +
    `<tr><td style="padding:0 24px 20px;"><a href="${escapeHtml(adminUrl)}" style="display:inline-block;background:#009dff;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:10px 18px;border-radius:3px;">Open in admin dashboard</a>` +
    `<p style="margin:8px 0 0;font-size:12px;color:#777;">Sign-in required.${isContact ? '' : ' Photos are private and can be viewed from the dashboard.'}</p></td></tr>` +
    `<tr><td style="padding:14px 24px;border-top:1px solid #e3e6ea;font-size:11px;color:#888;">Automatic notification from ${escapeHtml(cfg.sourceSite)}. Do not reply to this email; contact the customer directly.</td></tr>` +
    `</table></body></html>`;

  return { subject, html, text };
}

export function buildPayload(lead: Lead, cfg: Config): EmailPayload {
  const m = buildEmail(lead, cfg);
  return {
    from: cfg.from,
    to: [cfg.to], // recipient comes only from server-side configuration
    subject: m.subject,
    html: m.html,
    text: m.text,
    tags: [{ name: 'category', value: 'new_inquiry' }],
  };
}

/**
 * Maps a Resend HTTP status to an outcome, and whether acceptance is still possible.
 *   2xx                 accepted
 *   429                 defer   (rate limit / daily quota; attempt refunded)    definite
 *   401/403             retry   (key / sender configuration, fixable)            definite
 *   408, 409, 5xx       retry   (409 = same key still in progress)              UNCERTAIN
 *   other 4xx           permanent                                               definite
 */
export function classifyStatus(status: number): { outcome: Outcome; uncertain: boolean } {
  if (status >= 200 && status < 300) return { outcome: 'accepted', uncertain: false };
  if (status === 429) return { outcome: 'defer', uncertain: false };
  if (status === 401 || status === 403) return { outcome: 'retry', uncertain: false };
  if (status === 408 || status === 409 || status >= 500) return { outcome: 'retry', uncertain: true };
  return { outcome: 'permanent', uncertain: false };
}

/** Removes anything resembling a credential, email address or phone number, then truncates. */
export function sanitizeError(value: unknown): string {
  return clean(value, 2000)
    .replace(/re_[A-Za-z0-9_]{8,}/g, '[redacted-key]')
    .replace(/eyJ[A-Za-z0-9_.-]{20,}/g, '[redacted-token]')
    .replace(/[^\s@<>"']+@[^\s@<>"']+/g, '[redacted-email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[redacted-number]')
    .slice(0, 300);
}

export function retryDelaySeconds(attempts: number, retryAfter?: number): number {
  const base = RETRY_SCHEDULE_SECONDS[Math.min(Math.max(attempts, 1), RETRY_SCHEDULE_SECONDS.length) - 1];
  return Math.max(base, Math.min(retryAfter ?? 0, 86400));
}

export interface RunSummary {
  claimed: number;
  accepted: number;
  retry: number;
  failed: number;
  skipped: number;
}

/**
 * Claims due notifications and handles each claim once:
 *   payload: the stored payload if one exists (retries never rebuild it), else built
 *            from the lead and stored by beginSend before the first provider call;
 *   beginSend returning null (stale claim token, kill switch) means: do not send.
 */
export async function processNotifications(deps: Deps, cfg: Config, notificationId: number | null): Promise<RunSummary> {
  const summary: RunSummary = { claimed: 0, accepted: 0, retry: 0, failed: 0, skipped: 0 };
  const claimed = await deps.claim(notificationId, 10);
  summary.claimed = claimed.length;
  for (const n of claimed) {
    let result: SendResult;
    let attempted = false;
    try {
      let candidate: EmailPayload | null = n.payload ?? null;
      if (!candidate) {
        const lead = await deps.getLead(n.lead_id);
        if (!lead) {
          await deps.record(n.id, n.claim_token, { outcome: 'permanent', messageId: null, error: 'lead not found', retrySeconds: 0, attempted: false, uncertain: false });
          summary.failed++;
          continue;
        }
        candidate = buildPayload(lead, cfg);
      }
      const payload = await deps.beginSend(n.id, n.claim_token, candidate);
      if (!payload) {
        summary.skipped++; // superseded claim or notifications switched off: send nothing
        continue;
      }
      attempted = true;
      result = await deps.send(payload, n.idempotency_key);
    } catch (err) {
      // If the provider may have been contacted, the outcome is unknown.
      result = { outcome: 'retry', error: `unexpected: ${err instanceof Error ? err.message : String(err)}`, uncertain: attempted };
    }
    if (result.outcome === 'accepted') {
      await deps.record(n.id, n.claim_token, { outcome: 'accepted', messageId: result.messageId, error: null, retrySeconds: 0, attempted, uncertain: false });
      summary.accepted++;
    } else {
      const retrySeconds = result.outcome === 'defer'
        ? Math.max(300, Math.min(result.retryAfterSeconds ?? 3600, 86400))
        : retryDelaySeconds(n.attempts, result.retryAfterSeconds);
      // The database decides failed vs needs_review when attempts run out.
      await deps.record(n.id, n.claim_token, {
        outcome: result.outcome, messageId: null, error: sanitizeError(result.error),
        retrySeconds, attempted, uncertain: result.uncertain,
      });
      if (result.outcome === 'permanent') summary.failed++; else summary.retry++;
    }
  }
  return summary;
}

/** Constant-time secret comparison (compares SHA-256 digests, so lengths do not leak). */
export async function secretMatches(provided: string | null, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export interface HandlerEnv {
  webhookSecret: string;
  configured: boolean;
}

/** HTTP layer: POST only, shared-secret auth, body may only carry a notification id. */
export async function handle(req: Request, env: HandlerEnv, deps: Deps, cfg: Config): Promise<Response> {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (!env.webhookSecret || !(await secretMatches(req.headers.get('x-lead-notify-secret'), env.webhookSecret))) {
    return json(401, { error: 'unauthorized' });
  }
  if (!env.configured) return json(503, { error: 'not_configured' });
  let id: number | null = null;
  try {
    const body = await req.json();
    if (body && body.notification_id != null) {
      const n = Number(body.notification_id);
      if (!Number.isSafeInteger(n) || n <= 0) return json(400, { error: 'bad_request' });
      id = n;
    }
  } catch {
    return json(400, { error: 'bad_request' });
  }
  const summary = await processNotifications(deps, cfg, id);
  return json(200, summary);
}
