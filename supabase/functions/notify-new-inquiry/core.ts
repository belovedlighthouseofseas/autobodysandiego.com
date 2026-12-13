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
// R1.3 HTML presentation (owner reference design: dark automotive hero, white
// details card). Table layout + inline styles for Gmail/Outlook/Apple Mail; one
// <style> block only adds mobile stacking, so clients that drop it still render the
// desktop layout readably. Every dynamic value passes through escapeHtml; links are
// built only from a digits-only tel:, an isEmail()-validated mailto: and the
// UUID-validated admin URL. Images (hero art, lockup, icons) are decorative and served
// from <siteUrl>/assets/email/: the hero has a solid navy fallback, the lockup's alt
// text carries the brand, and icons have empty alt text, so the email reads fully
// with images blocked. No customer photo is ever embedded or linked.
// ---------------------------------------------------------------------------
const FONT = `'Segoe UI',Roboto,'Helvetica Neue',Helvetica,Arial,sans-serif`;
const C = {
  navy: '#050d1a', navy2: '#0a1a2e', barLine: '#1d3a5c', blue: '#1a8cff', blueDeep: '#0057d9', blueText: '#1a73e8',
  ink: '#16202e', body: '#2b3646', muted: '#5f6b7a', zebra: '#f3f6fa', line: '#e3e8ef', note: '#eaf3fc', page: '#e9edf2',
};

interface View {
  isContact: boolean; subject: string; heading: string; adminUrl: string; message: string; messageLabel: string;
  phone: string; email: string; photos: number; vehicle: string; rows: Map<string, string>;
  reference: string; siteUrl: string; sourceSite: string;
}

const ROW_ICON: Record<string, string> = {
  'Inquiry type': 'tag', 'Name': 'user', 'Phone': 'phone', 'Email': 'mail', 'Preferred contact': 'chat', 'Topic': 'tag',
  'Vehicle': 'car', 'City': 'pin', 'Damage category': 'damage', 'Payment / insurance': 'shield', 'Drivable': 'check',
  'Photos uploaded': 'image', 'Submitted': 'calendar', 'Source': 'link',
};

function img(base: string, file: string, size: number, alt = ''): string {
  return `<img src="${escapeHtml(base)}/assets/email/${file}" width="${size}" height="${size}" alt="${escapeHtml(alt)}" style="display:block;border:0;outline:none;width:${size}px;height:${size}px;">`;
}

function valueHtml(key: string, v: string, siteUrl: string): string {
  const safe = escapeHtml(v);
  const link = `color:${C.blueText};text-decoration:underline;`;
  if (key === 'Phone') {
    const digits = v.replace(/[^\d+]/g, '');
    return digits ? `<a href="tel:${escapeHtml(digits)}" style="${link}">${safe}</a>` : safe;
  }
  if (key === 'Email' && isEmail(v)) return `<a href="mailto:${escapeHtml(v)}" style="${link}">${safe}</a>`;
  if (key === 'Source') return safe.replace('.com/', '.com/<wbr>'); // break after the domain, not mid-word
  return safe;
}

/** "Sat, Dec 12, 2026, 11:42 AM PST" -> "Dec 12, 11:42 AM" for the compact summary bar. */
function shortWhen(full: string): string {
  return full.replace(/^[A-Za-z]{3}, /, '').replace(/, \d{4},/, ',').replace(/ [A-Z]{2,4}$/, '');
}

function detailRows(keys: string[], v: View): string {
  const present = keys.filter((k) => v.rows.has(k));
  return present.map((k, i) => {
    const bg = i % 2 === 0 ? `background:${C.zebra};` : '';
    return `<tr><td width="26" valign="top" style="${bg}padding:9px 0 9px 10px;border-radius:6px 0 0 6px;">${img(v.siteUrl, `i-r-${ROW_ICON[k] ?? 'tag'}.png`, 20)}</td>` +
      `<td class="dl" width="118" valign="top" style="${bg}padding:10px 8px;font-family:${FONT};font-size:13px;line-height:18px;font-weight:700;color:${C.ink};">${escapeHtml(k)}</td>` +
      `<td valign="top" style="${bg}padding:10px 10px 10px 0;border-radius:0 6px 6px 0;font-family:${FONT};font-size:13px;line-height:18px;color:${C.body};word-break:break-word;">${valueHtml(k, v.rows.get(k)!, v.siteUrl)}</td></tr>` +
      `<tr><td colspan="3" height="4" style="height:4px;line-height:4px;font-size:0;">&nbsp;</td></tr>`;
  }).join('');
}

function summaryCell(v: View, icon: string, labelText: string, value: string, last: boolean): string {
  const border = last ? '' : `border-right:1px solid ${C.barLine};`;
  const shown = value ? escapeHtml(value) : '<span style="color:#7f93a8;font-weight:400;">Not provided</span>';
  return `<td class="sc" width="25%" valign="middle" style="${border}padding:14px 12px;">` +
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td valign="middle" style="padding-right:10px;">${img(v.siteUrl, `i-s-${icon}.png`, 30)}</td>` +
    `<td valign="middle"><p style="margin:0;font-family:${FONT};font-size:9px;line-height:12px;letter-spacing:1.6px;text-transform:uppercase;color:#a9bdd2;font-weight:700;">${escapeHtml(labelText)}</p>` +
    `<p style="margin:3px 0 0;font-family:${FONT};font-size:13px;line-height:17px;color:#ffffff;font-weight:700;">${shown}</p></td>` +
    `</tr></table></td>`;
}

function heading2(textValue: string): string {
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td style="font-family:${FONT};font-size:13px;line-height:18px;letter-spacing:2.4px;text-transform:uppercase;color:${C.ink};font-weight:800;padding-right:14px;">${escapeHtml(textValue)}</td>` +
    `<td valign="middle"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td width="48" height="3" bgcolor="${C.blue}" style="width:48px;height:3px;line-height:3px;font-size:0;background:${C.blue};border-radius:2px;">&nbsp;</td></tr></table></td>` +
    `</tr></table>`;
}

function renderHtml(v: View): string {
  const r = v.rows;
  const name = r.get('Name') ?? '';
  const preheader = [v.isContact ? 'New contact message' : 'New repair estimate request', name, v.isContact ? r.get('Topic') : v.vehicle]
    .filter(Boolean).join(' · ');
  const pill = v.isContact ? 'Contact message notification' : 'Repair lead notification';
  const [h1a, h1b] = v.isContact ? ['New Contact', 'Message'] : ['New Repair Estimate', 'Request'];

  const summary = v.isContact
    ? [summaryCell(v, 'tag', 'Topic', r.get('Topic') ?? '', false), summaryCell(v, 'chat', 'Preferred contact', r.get('Preferred contact') ?? '', false),
      summaryCell(v, 'calendar', 'Submitted', shortWhen(r.get('Submitted') ?? ''), false), summaryCell(v, 'mail', 'Reply to', v.email ? 'Email on file' : (v.phone ? 'Phone on file' : ''), true)]
    : [summaryCell(v, 'wrench', 'Inquiry type', 'Repair estimate', false), summaryCell(v, 'chat', 'Preferred contact', r.get('Preferred contact') ?? '', false),
      summaryCell(v, 'calendar', 'Submitted', shortWhen(r.get('Submitted') ?? ''), false), summaryCell(v, 'image', 'Photos', v.photos ? `${v.photos} uploaded` : 'None', true)];

  const left = detailRows(['Inquiry type', 'Name', 'Phone', 'Email', 'Preferred contact'], v);
  const right = v.isContact
    ? detailRows(['Topic', 'Submitted', 'Source'], v)
    : detailRows(['Vehicle', 'City', 'Damage category', 'Payment / insurance', 'Drivable', 'Photos uploaded', 'Submitted', 'Source'], v);

  const quick: string[] = [];
  const digits = v.phone.replace(/[^\d+]/g, '');
  const ghost = `display:inline-block;font-family:${FONT};font-size:13px;line-height:18px;font-weight:700;color:${C.blueDeep};text-decoration:none;border:1px solid #b9d3f2;border-radius:6px;padding:9px 16px;background:#ffffff;`;
  if (digits) quick.push(`<a href="tel:${escapeHtml(digits)}" style="${ghost}">Call customer</a>`);
  if (isEmail(v.email)) quick.push(`<a href="mailto:${escapeHtml(v.email)}" style="${ghost}">Email customer</a>`);

  const privacy = v.isContact
    ? 'This message contains customer contact information. Handle it confidentially and do not forward it.'
    : 'This message contains customer information. Photos are never attached to email; they stay in private storage and open only in the signed-in dashboard.';

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">` +
    `<title>${escapeHtml(v.subject)}</title>` +
    `<style>@media only screen and (max-width:620px){.hp{padding:22px 18px 18px!important;background-position:left top!important}.cta{font-size:15px!important;padding:13px 18px!important}.arr{display:none!important}.bp{padding-left:16px!important;padding-right:16px!important}` +
    `.h1{font-size:26px!important;line-height:31px!important}.sc{display:inline-block!important;width:50%!important;box-sizing:border-box;border-right:0!important;border-bottom:1px solid ${C.barLine}!important}` +
    `.col{display:block!important;width:100%!important;padding:0!important}.colr{border-left:0!important}.lock{width:230px!important;height:auto!important}.dl{width:104px!important}}</style></head>` +
    `<body style="margin:0;padding:0;background:${C.page};" bgcolor="${C.page}">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.page}" style="background:${C.page};"><tr><td align="center" style="padding:24px 8px;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;border-radius:14px;overflow:hidden;background:#ffffff;" bgcolor="#ffffff">` +
    // ---- Hero
    `<tr><td class="hp" bgcolor="${C.navy}" background="${escapeHtml(v.siteUrl)}/assets/email/hero.jpg" style="background-color:${C.navy};background-image:url('${escapeHtml(v.siteUrl)}/assets/email/hero.jpg');background-size:cover;background-position:center right;padding:26px 28px 22px;">` +
    `<img class="lock" src="${escapeHtml(v.siteUrl)}/assets/email/lockup.png" width="270" height="49" alt="AUTO BODY FIX" style="display:block;border:0;outline:none;width:270px;height:49px;font-family:${FONT};font-size:24px;line-height:49px;font-weight:800;letter-spacing:1px;color:#ffffff;">` +
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-top:22px;"><tr><td style="border:1.5px solid ${C.blue};border-radius:999px;padding:5px 14px;font-family:${FONT};font-size:11px;line-height:14px;letter-spacing:2px;text-transform:uppercase;color:#ffffff;font-weight:800;background:rgba(5,13,26,.6);">${escapeHtml(pill)}</td></tr></table>` +
    `<h1 class="h1" style="margin:12px 0 0;font-family:${FONT};font-size:34px;line-height:40px;font-weight:800;color:#ffffff;letter-spacing:-.4px;">${escapeHtml(h1a)} <span style="color:#3aa0ff;font-style:italic;">${escapeHtml(h1b)}</span></h1>` +
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-top:12px;"><tr><td width="64" height="4" bgcolor="${C.blue}" style="width:64px;height:4px;line-height:4px;font-size:0;background:${C.blue};border-radius:2px;">&nbsp;</td></tr></table>` +
    `<p style="margin:12px 0 0;font-family:${FONT};font-size:14px;line-height:20px;color:#c6d4e3;">` +
    (name ? `From <strong style="color:#ffffff;">${escapeHtml(name)}</strong>` : 'New inquiry') +
    (v.reference ? ` &nbsp;·&nbsp; Ref ${escapeHtml(v.reference)}` : '') + `</p>` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.navy2}" style="margin-top:20px;background:rgba(10,26,46,.88);border:1px solid ${C.barLine};border-radius:12px;"><tr>${summary.join('')}</tr></table>` +
    `</td></tr>` +
    // ---- Details card
    `<tr><td class="bp" style="padding:24px 28px 6px;">${heading2(v.isContact ? 'Contact details' : 'Request details')}</td></tr>` +
    `<tr><td class="bp" style="padding:12px 28px 4px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td class="col" width="49%" valign="top" style="padding-right:10px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${left}</table></td>` +
    
    `<td class="col colr" width="51%" valign="top" style="padding-left:12px;border-left:1px solid ${C.line};"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${right}</table></td>` +
    `</tr></table></td></tr>` +
    // ---- Message
    `<tr><td class="bp" style="padding:18px 28px 10px;">${heading2(v.messageLabel)}</td></tr>` +
    `<tr><td class="bp" style="padding:4px 28px 6px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td bgcolor="${C.note}" style="background:${C.note};border-left:4px solid ${C.blueText};border-radius:0 8px 8px 0;padding:14px 18px;font-family:${FONT};font-size:15px;line-height:23px;color:${C.ink};font-style:italic;white-space:pre-wrap;word-break:break-word;">` +
    (v.message ? escapeHtml(v.message) : `<span style="color:${C.muted};">None provided</span>`) +
    `</td></tr></table></td></tr>` +
    // ---- Actions
    `<tr><td class="bp" align="center" style="padding:22px 28px 6px;">` +
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center"><tr><td bgcolor="${C.blueDeep}" style="border-radius:8px;background:${C.blueDeep};background-image:linear-gradient(180deg,${C.blue} 0%,${C.blueDeep} 100%);box-shadow:0 6px 18px rgba(0,87,217,.35);">` +
    `<a class="cta" href="${escapeHtml(v.adminUrl)}" style="display:inline-block;padding:14px 30px;font-family:${FONT};font-size:17px;line-height:22px;font-weight:800;color:#ffffff;text-decoration:none;">` +
    `<img src="${escapeHtml(v.siteUrl)}/assets/email/i-w-link.png" width="20" height="20" alt="" style="display:inline-block;vertical-align:-4px;border:0;margin-right:10px;width:20px;height:20px;">Open in Admin Dashboard` +
    `<img class="arr" src="${escapeHtml(v.siteUrl)}/assets/email/i-w-arrow.png" width="20" height="20" alt="" style="display:inline-block;vertical-align:-4px;border:0;margin-left:12px;width:20px;height:20px;"></a></td></tr></table>` +
    (quick.length ? `<p style="margin:14px 0 0;">${quick.join('&nbsp;&nbsp;')}</p>` : '') +
    `</td></tr>` +
    // ---- Security footer
    `<tr><td class="bp" style="padding:18px 28px 22px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-top:1px solid ${C.line};"><tr><td align="center" style="padding-top:16px;">` +
    `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center"><tr><td valign="middle" style="padding-right:8px;">${img(v.siteUrl, 'i-f-lock.png', 18)}</td>` +
    `<td valign="middle" style="font-family:${FONT};font-size:13px;line-height:18px;color:${C.body};">Sign-in required.${v.isContact ? '' : ' Photos are private and can be viewed from the dashboard.'}</td></tr></table>` +
    `<p style="margin:10px 0 0;font-family:${FONT};font-size:11px;line-height:17px;color:${C.muted};">${escapeHtml(privacy)} Do not reply to this email; contact the customer directly.</p>` +
    `<p style="margin:6px 0 0;font-family:${FONT};font-size:11px;line-height:17px;color:${C.muted};">Automatic notification from ${escapeHtml(v.sourceSite)} · Auto Body Fix · 6580 Federal Blvd, Lemon Grove, CA 91945</p>` +
    `</td></tr></table></td></tr>` +
    // ---- Bottom accent bar
    `<tr><td bgcolor="${C.navy}" style="background:${C.navy};font-size:0;line-height:0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>` +
    `<td width="52%" height="12" style="height:12px;background:${C.navy};font-size:0;">&nbsp;</td><td width="14%" height="12" bgcolor="${C.blue}" style="height:12px;background:${C.blue};background-image:linear-gradient(90deg,${C.blueDeep},${C.blue},#5cc8ff);font-size:0;">&nbsp;</td><td width="34%" height="12" style="height:12px;background:${C.navy};font-size:0;">&nbsp;</td>` +
    `</tr></table></td></tr>` +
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
