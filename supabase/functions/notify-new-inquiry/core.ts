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

  const html = renderHtml({
    isContact, subject, heading, adminUrl, message, messageLabel, phone, email, photos, vehicle,
    rows: new Map(shown),
    reference: UUID_RE.test(lead.id) ? lead.id.slice(0, 8).toUpperCase() : '',
    siteUrl: cfg.siteUrl.replace(/\/+$/, ''),
    sourceSite: cfg.sourceSite,
  });

  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// R1.3 HTML presentation. Table layout + inline styles for Gmail/Outlook/Apple Mail;
// one <style> block only adds mobile stacking (clients that drop it still render the
// desktop layout readably). Every dynamic value passes through escapeHtml; links are
// built only from a digits-only tel:, an isEmail()-validated mailto: and the
// UUID-validated admin URL. The logo is decorative: its alt text carries the brand
// when images are blocked, and nothing else depends on images.
// ---------------------------------------------------------------------------
const C = {
  page: '#05070a', card: '#0b0f14', panel: '#11161d', line: '#1b2230', lineBright: '#2a3242',
  text: '#f2f4f7', soft: '#dde3ea', muted: '#9aa4b2', faint: '#6b7585', accent: '#009dff', deep: '#0057d9',
};
const FONT = `'Segoe UI',Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif`;
const MONO = `'SFMono-Regular',Menlo,Consolas,'Liberation Mono',monospace`;

interface View {
  isContact: boolean; subject: string; heading: string; adminUrl: string; message: string; messageLabel: string;
  phone: string; email: string; photos: number; vehicle: string; rows: Map<string, string>;
  reference: string; siteUrl: string; sourceSite: string;
}

function eyebrow(textValue: string, color: string = C.accent): string {
  return `<p style="margin:0;font-family:${MONO};font-size:11px;line-height:16px;letter-spacing:2px;text-transform:uppercase;color:${color};font-weight:bold;">${escapeHtml(textValue)}</p>`;
}

function valueCell(key: string, v: string): string {
  const safe = escapeHtml(v);
  const link = `color:${C.accent};text-decoration:none;font-weight:600;`;
  if (key === 'Phone') {
    const digits = v.replace(/[^\d+]/g, '');
    return digits ? `<a href="tel:${escapeHtml(digits)}" style="${link}">${safe}</a>` : safe;
  }
  if (key === 'Email' && isEmail(v)) return `<a href="mailto:${escapeHtml(v)}" style="${link}">${safe}</a>`;
  return safe;
}

function section(title: string, keys: string[], rows: Map<string, string>): string {
  const present = keys.filter((k) => rows.has(k));
  if (!present.length) return '';
  const body = present.map((k, i) => {
    const border = i < present.length - 1 ? `border-bottom:1px solid ${C.line};` : '';
    return `<tr><td class="lbl" width="38%" style="padding:11px 12px 11px 0;${border}font-family:${FONT};font-size:13px;line-height:19px;color:${C.muted};vertical-align:top;">${escapeHtml(k)}</td>` +
      `<td class="val" style="padding:11px 0;${border}font-family:${FONT};font-size:15px;line-height:21px;color:${C.text};vertical-align:top;word-break:break-word;">${valueCell(k, rows.get(k)!)}</td></tr>`;
  }).join('');
  return `<tr><td class="px" style="padding:0 32px 18px;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.panel}" style="background:${C.panel};border:1px solid ${C.line};border-left:3px solid ${C.accent};border-radius:6px;">` +
    `<tr><td style="padding:16px 20px 4px;">${eyebrow(title)}</td></tr>` +
    `<tr><td style="padding:0 20px 6px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${body}</table></td></tr>` +
    `</table></td></tr>`;
}

function tile(labelText: string, value: string, width: string): string {
  const shown = value
    ? `<span style="color:${C.text};">${escapeHtml(value)}</span>`
    : `<span style="color:${C.faint};">Not provided</span>`;
  return `<td class="tile" width="${width}" valign="top" style="padding:0 4px;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.panel}" style="background:${C.panel};border:1px solid ${C.line};border-radius:6px;">` +
    `<tr><td style="padding:14px 14px 13px;">${eyebrow(labelText, C.muted)}` +
    `<p style="margin:6px 0 0;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;word-break:break-word;">${shown}</p></td></tr></table></td>`;
}

function button(href: string, labelText: string, primary: boolean): string {
  const style = primary
    ? `background:${C.accent};border:1px solid ${C.accent};color:#ffffff;`
    : `background:${C.card};border:1px solid ${C.lineBright};color:${C.text};`;
  return `<a href="${escapeHtml(href)}" style="${style}display:inline-block;font-family:${FONT};font-size:14px;line-height:20px;font-weight:700;letter-spacing:.3px;text-decoration:none;padding:12px 22px;border-radius:4px;">${escapeHtml(labelText)}</a>`;
}

function renderHtml(v: View): string {
  const r = v.rows;
  const kind = v.isContact ? 'General contact' : 'Repair estimate';
  const name = r.get('Name') ?? '';
  const preheader = [v.isContact ? 'New contact message' : 'New estimate request', name, v.isContact ? r.get('Topic') : v.vehicle]
    .filter(Boolean).join(' · ');

  const tiles = v.isContact
    ? [tile('Topic', r.get('Topic') ?? '', '34%'), tile('Reply by', r.get('Preferred contact') ?? '', '33%'), tile('Received', r.get('Submitted') ?? '', '33%')]
    : [tile('Vehicle', v.vehicle, '34%'), tile('Damage', r.get('Damage category') ?? '', '33%'),
      tile('Photos', v.photos ? `${v.photos} private` : '', '33%')];

  const quick: string[] = [];
  const digits = v.phone.replace(/[^\d+]/g, '');
  if (digits) quick.push(button(`tel:${digits}`, 'Call customer', false));
  if (isEmail(v.email)) quick.push(button(`mailto:${v.email}`, 'Email customer', false));

  const customer = section('Customer', ['Name', 'Phone', 'Email', 'Preferred contact'], r);
  const details = v.isContact
    ? ''
    : section('Vehicle & damage', ['Vehicle', 'City', 'Damage category', 'Payment / insurance', 'Drivable', 'Photos uploaded'], r);
  const source = r.get('Source') ?? '';

  const messageBlock = `<tr><td class="px" style="padding:0 32px 22px;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.panel}" style="background:${C.panel};border:1px solid ${C.line};border-radius:6px;">` +
    `<tr><td style="padding:16px 20px 0;">${eyebrow(v.messageLabel)}</td></tr>` +
    `<tr><td style="padding:10px 20px 18px;font-family:${FONT};font-size:15px;line-height:23px;color:${C.soft};white-space:pre-wrap;word-break:break-word;">` +
    (v.message ? escapeHtml(v.message) : `<em style="color:${C.faint};">None provided</em>`) +
    `</td></tr></table></td></tr>`;

  const privacy = v.isContact
    ? 'This message contains customer contact information. Handle it confidentially.'
    : 'This message contains customer information. Photos are never attached to email: they stay in private storage and open only in the signed-in dashboard.';

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light">` +
    `<title>${escapeHtml(v.subject)}</title>` +
    `<style>@media only screen and (max-width:620px){.px{padding-left:16px!important;padding-right:16px!important}` +
    `.tile{display:block!important;width:100%!important;padding:0 0 8px!important}.tiles{padding-left:16px!important;padding-right:16px!important}` +
    `.lbl{display:block!important;width:100%!important;padding:10px 0 0!important;border-bottom:0!important}.val{display:block!important;width:100%!important;padding:2px 0 10px!important}` +
    `.btn-cell{display:block!important;padding:0 0 10px!important}.h1{font-size:24px!important;line-height:30px!important}}</style></head>` +
    `<body style="margin:0;padding:0;background:${C.page};" bgcolor="${C.page}">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.page};">${escapeHtml(preheader)}</div>` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.page}" style="background:${C.page};"><tr><td align="center" style="padding:28px 10px;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.card}" style="max-width:640px;background:${C.card};border:1px solid ${C.line};border-radius:10px;overflow:hidden;">` +
    // Brand header
    `<tr><td bgcolor="#000000" style="background:#000000;background-image:linear-gradient(135deg,#000000 0%,#06101c 60%,#0a2236 100%);padding:24px 32px 22px;" class="px">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td valign="middle"><img src="${escapeHtml(v.siteUrl)}/assets/abf-header-logo.png" width="236" height="36" alt="AUTO BODY FIX" style="display:block;border:0;outline:none;width:236px;max-width:100%;height:auto;font-family:${FONT};font-size:22px;line-height:36px;font-weight:800;letter-spacing:2px;color:#ffffff;"></td>` +
    `<td valign="middle" align="right" style="font-family:${MONO};font-size:10px;line-height:14px;letter-spacing:2px;text-transform:uppercase;color:${C.muted};white-space:nowrap;">Owner<br>alert</td>` +
    `</tr></table></td></tr>` +
    // Signature speed line
    `<tr><td height="3" bgcolor="${C.accent}" style="height:3px;line-height:3px;font-size:0;background:${C.accent};background-image:linear-gradient(90deg,${C.deep} 0%,${C.accent} 45%,#7fd3ff 70%,${C.accent} 100%);">&nbsp;</td></tr>` +
    // Headline
    `<tr><td class="px" style="padding:30px 32px 8px;">` +
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td bgcolor="#062a45" style="background:#062a45;border:1px solid #0b4f7f;border-radius:999px;padding:5px 12px;font-family:${MONO};font-size:11px;line-height:14px;letter-spacing:2px;text-transform:uppercase;color:#7fd3ff;font-weight:bold;">${escapeHtml(kind)}</td></tr></table>` +
    `<h1 class="h1" style="margin:16px 0 6px;font-family:${FONT};font-size:28px;line-height:34px;font-weight:800;color:#ffffff;letter-spacing:-.3px;">${escapeHtml(v.heading.charAt(0).toUpperCase() + v.heading.slice(1))}</h1>` +
    `<p style="margin:0;font-family:${FONT};font-size:15px;line-height:22px;color:${C.muted};">` +
    (name ? `From <span style="color:${C.text};font-weight:600;">${escapeHtml(name)}</span>` : 'New inquiry') +
    (r.get('Submitted') ? ` · ${escapeHtml(r.get('Submitted')!)}` : '') +
    (v.reference ? ` · <span style="font-family:${MONO};color:${C.faint};">Ref ${escapeHtml(v.reference)}</span>` : '') +
    `</p></td></tr>` +
    // Summary tiles
    `<tr><td class="tiles" style="padding:20px 28px 18px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>${tiles.join('')}</tr></table></td></tr>` +
    customer + messageBlock + details +
    // Actions
    `<tr><td class="px" style="padding:4px 32px 8px;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td class="btn-cell" style="padding:0 10px 10px 0;">${button(v.adminUrl, 'Open in admin dashboard', true)}</td>` +
    quick.map((b) => `<td class="btn-cell" style="padding:0 10px 10px 0;">${b}</td>`).join('') +
    `</tr></table>` +
    `<p style="margin:4px 0 0;font-family:${FONT};font-size:13px;line-height:19px;color:${C.muted};">Dashboard sign-in required.${v.isContact ? '' : ' Customer photos are viewable there only.'}</p>` +
    (source ? `<p style="margin:6px 0 0;font-family:${FONT};font-size:13px;line-height:19px;color:${C.faint};">Submitted via <span style="color:${C.muted};">${escapeHtml(source)}</span></p>` : '') +
    `</td></tr>` +
    // Security footer
    `<tr><td class="px" style="padding:26px 32px 28px;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid ${C.line};"><tr><td style="padding-top:20px;">` +
    `<p style="margin:0 0 8px;font-family:${MONO};font-size:10px;line-height:14px;letter-spacing:2px;text-transform:uppercase;color:${C.faint};font-weight:bold;">Private &amp; confidential</p>` +
    `<p style="margin:0 0 10px;font-family:${FONT};font-size:12px;line-height:18px;color:${C.faint};">${escapeHtml(privacy)} Do not forward it. Do not reply to this email; contact the customer directly.</p>` +
    `<p style="margin:0;font-family:${FONT};font-size:12px;line-height:18px;color:${C.faint};">Automatic notification from ${escapeHtml(v.sourceSite)} · Auto Body Fix · 6580 Federal Blvd, Lemon Grove, CA 91945</p>` +
    `</td></tr></table></td></tr>` +
    `</table></td></tr></table></body></html>`;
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
