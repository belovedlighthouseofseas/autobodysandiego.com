// R1.2 preflight checker: compares the SQL Editor preflight output with what the
// R1.2 migration assumes, and prints a Markdown compatibility report.
// Usage: node supabase/inspection/r1_2_preflight_check.mjs <preflight-result.json> [report.md]
// Accepts the raw JSON document, a SQL Editor JSON export ([{"r12_preflight": ...}]),
// or a CSV export with the JSON in a single cell. Email addresses are masked in the report.
// Exit code: 0 = compatible with all evidence present, 2 = at least one BLOCK, 3 = no BLOCK but evidence missing.
import fs from 'node:fs';

const [inPath, outPath] = process.argv.slice(2);
if (!inPath) { console.error('usage: node r1_2_preflight_check.mjs <preflight-result.json> [report.md]'); process.exit(64); }

function load(raw) {
  raw = raw.replace(/^﻿/, '').trim();
  try {
    let v = JSON.parse(raw);
    if (Array.isArray(v)) v = v[0];
    if (v && v.r12_preflight !== undefined) v = v.r12_preflight;
    if (typeof v === 'string') v = JSON.parse(v);
    return v;
  } catch {
    // CSV: header line "r12_preflight", then one quoted cell with doubled quotes
    const body = raw.split(/\r?\n/).slice(1).join('\n').trim();
    const unq = body.startsWith('"') ? body.slice(1, -1).replace(/""/g, '"') : body;
    return JSON.parse(unq);
  }
}
const pf = load(fs.readFileSync(inPath, 'utf8'));
const mask = (s) => String(s ?? '').replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/g, '$1***@$2');

const findings = [];
const add = (level, area, text) => findings.push({ level, area, text: mask(text) });
const PASS = (a, t) => add('PASS', a, t), WARN = (a, t) => add('WARN', a, t), BLOCK = (a, t) => add('BLOCK', a, t), INFO = (a, t) => add('INFO', a, t);
// EVIDENCE = the section was not collected: never treated as a pass or as a defect.
const EVIDENCE = (a, t) => add('EVIDENCE', a, t);

// ---------- meta
const major = parseInt(String(pf.meta?.server_version || '0'), 10);
if (!pf.meta?.server_version) EVIDENCE('Postgres', 'server version not collected');
else if (major >= 15) PASS('Postgres', `server ${pf.meta.server_version}`); else WARN('Postgres', `server ${pf.meta?.server_version}: R1.2 tested on 17; check jsonb/plpgsql features`);
if (pf.meta?.preflight_version !== 'r1.2-rev3') WARN('Preflight', `unexpected preflight version ${pf.meta?.preflight_version}`);

// ---------- leads columns the migration and trigger reference
const cols = Object.fromEntries((pf.leads_columns || []).map(c => [c.name, c]));
if (!pf.leads_columns) BLOCK('leads', 'public.leads not found');
const required = ['id', 'created_at', 'updated_at', 'name', 'phone', 'email', 'status', 'notes', 'what_happened', 'photo_paths',
  'source_url', 'user_agent', 'vehicle_year', 'vehicle_make', 'vehicle_model', 'city', 'damage_type', 'pay_type', 'drivable', 'preferred_contact'];
const missing = required.filter(c => !cols[c]);
if (missing.length) BLOCK('leads columns', `missing columns referenced by the migration/trigger/function: ${missing.join(', ')}`);
else PASS('leads columns', `all ${required.length} referenced columns exist`);
if (cols.id && cols.id.udt !== 'uuid') BLOCK('leads.id', `type ${cols.id.udt}, migration assumes uuid (trigger assigns gen_random_uuid())`);
else if (cols.id) PASS('leads.id', 'uuid');
if (cols.photo_paths && !String(cols.photo_paths.udt).startsWith('_')) BLOCK('leads.photo_paths', `type ${cols.photo_paths.udt}, migration assumes an array`);
for (const c of ['created_at', 'updated_at']) if (cols[c] && !/timestamp/.test(cols[c].type)) BLOCK(`leads.${c}`, `type ${cols[c].type}, trigger assigns now()`);
const statusUdt = cols.status?.udt;
if (cols.status) {
  const labels = pf.leads_enums?.[statusUdt];
  if (pf.leads_enums == null) EVIDENCE('leads enums', "enum labels not collected (status default is 'new'::lead_status per column default)");
  if (pf.leads_enums && pf.leads_enums.contact_method) (pf.leads_enums.contact_method.includes('email') ? PASS : BLOCK)('preferred_contact enum', `contact_method: ${pf.leads_enums.contact_method.join(', ')} (contact form sends "email")`);
  if (labels) (labels.includes('new') ? PASS : BLOCK)('leads.status', `enum ${statusUdt}: ${labels.join(', ')}${labels.includes('new') ? '' : ' (trigger sets "new")'}`);
  else INFO('leads.status', `type ${cols.status.type} (trigger sets "new")`);
}
for (const c of ['inquiry_type', 'contact_topic', 'ip_hint']) INFO(`leads.${c}`, cols[c] ? `already exists (${cols[c].udt}); migration uses add column if not exists` : 'will be added');
if (cols.inquiry_type && cols.inquiry_type.udt !== 'text') BLOCK('leads.inquiry_type', `exists with type ${cols.inquiry_type.udt}; migration expects text`);
for (const c of ['phone', 'vehicle_year', 'vehicle_make', 'vehicle_model', 'city', 'damage_type', 'pay_type', 'drivable'])
  if (cols[c]) INFO(`leads.${c}`, `nullable=${cols[c].nullable} (migration relaxes NOT NULL)`);

// ---------- constraints, indexes, triggers
const migConstraints = ['leads_inquiry_type_check', 'leads_contact_topic_len', 'leads_estimate_requires_phone', 'leads_contact_requires_email_and_message', 'leads_public_field_lengths'];
for (const c of pf.leads_constraints || []) {
  if (migConstraints.includes(c.name)) WARN('constraint name', `${c.name} already exists (${c.def}); the migration drops and recreates it`);
  else if (c.type === 'c') INFO('existing CHECK', `${c.name}: ${c.def}`);
}
for (const t of pf.leads_triggers || []) {
  if (/^r12_/.test(t.name)) WARN('trigger name', `${t.name} already exists: R1.2 partly applied?`);
  else if (/BEFORE UPDATE ON/i.test(t.def) && !/INSERT/i.test(t.def)) INFO('existing trigger', `${t.name}: UPDATE-only (${t.def}); no interaction with R1.2 INSERT triggers`);
  else WARN('existing trigger', `${t.name}: ${t.def} — review interaction with R1.2 BEFORE/AFTER INSERT triggers`);
}
if (!(pf.leads_triggers || []).length) PASS('leads triggers', 'none: no interaction with R1.2 triggers');
for (const i of pf.name_conflicts?.index_names || []) WARN('index name', `${i} already exists (migration uses if not exists)`);

// ---------- RLS, policies, grants
const rls = Object.fromEntries((pf.rls || []).map(r => [r.table, r]));
(rls['public.leads']?.enabled ? PASS : BLOCK)('RLS', `public.leads RLS enabled=${rls['public.leads']?.enabled} forced=${rls['public.leads']?.forced}`);
const leadPolicies = (pf.policies || []).filter(p => p.table === 'public.leads');
const roles = (p) => String(p.roles).replace(/[{}]/g, '').split(',').map(s => s.trim());
const selectPol = leadPolicies.filter(p => p.cmd === 'SELECT' || p.cmd === 'ALL');
const insertPol = leadPolicies.filter(p => p.cmd === 'INSERT' || p.cmd === 'ALL');
const updatePol = leadPolicies.filter(p => p.cmd === 'UPDATE' || p.cmd === 'ALL');
for (const p of leadPolicies) INFO('leads policy', `${p.name} [${p.cmd}] roles=${roles(p).join('/')} using=${p.using ?? '—'} check=${p.check ?? '—'}`);
const anonSelect = selectPol.filter(p => roles(p).some(r => r === 'anon' || r === 'public'));
if (anonSelect.length) BLOCK('leads SELECT', `anon/public can SELECT leads via ${anonSelect.map(p => p.name).join(', ')}: notification visibility reuses this policy`);
const adminSelect = selectPol.filter(p => roles(p).includes('authenticated'));
if (!adminSelect.length) BLOCK('admin model', 'no SELECT policy for authenticated on leads: admin dashboard model unknown');
else {
  const unrestricted = adminSelect.filter(p => !p.using || /^\(?true\)?$/i.test(String(p.using).trim()));
  if (unrestricted.length) BLOCK('admin model', `SELECT policy ${unrestricted.map(p => p.name).join(', ')} lets EVERY signed-in user read leads; lead_notifications would inherit that`);
  else {
    const emails = [...new Set(adminSelect.flatMap(p => String(p.using).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []))];
    PASS('admin model', `leads SELECT for authenticated is restricted (${adminSelect.map(p => p.name).join(', ')}); ${emails.length} allowlisted address(es): ${emails.join(', ') || '(via function/table)'}; lead_notifications reuses it`);
    if (emails.length < 2) WARN('admin accounts', `${emails.length} address(es) in the leads SELECT policy; the owner has used two admin accounts. R1.2 inherits this policy and changes no addresses — confirm intended`);
  }
}
const g = pf.leads_grants || {};
(g.anon?.insert ? PASS : BLOCK)('anon INSERT', `grant=${!!g.anon?.insert}; policies: ${insertPol.filter(p => roles(p).some(r => r === 'anon' || r === 'public')).map(p => p.name).join(', ') || 'none'}`);
const authInsertPolicies = insertPol.filter(p => roles(p).some(r => r === 'authenticated' || r === 'public'));
INFO('authenticated INSERT', `grant=${!!g.authenticated?.insert}; policies: ${authInsertPolicies.map(p => p.name).join(', ') || 'none'} → ${g.authenticated?.insert && authInsertPolicies.length
  ? 'signed-in users CAN insert: R1.2 hardening covers them (tested)'
  : 'signed-in users cannot insert today (a signed-in admin submitting the public form would be refused, unchanged by R1.2)'}`);
if (updatePol.some(p => roles(p).some(r => r === 'anon' || r === 'public'))) BLOCK('leads UPDATE', 'anon/public UPDATE policy exists on leads');
if (g.anon?.select && !anonSelect.length) INFO('anon SELECT grant', 'anon holds a SELECT grant but no policy allows rows (RLS denies): unchanged');

// ---------- historical compatibility
const lc = pf.leads_counts || {};
INFO('leads', `${lc.total} rows; by status ${JSON.stringify(pf.leads_by_status || {})}; newest ${lc.newest_at}`);
(lc.estimate_without_phone ? BLOCK : PASS)('history vs leads_estimate_requires_phone', `${lc.estimate_without_phone ?? '?'} historical row(s) without phone${lc.estimate_without_phone ? ': an admin UPDATE of these would fail the NOT VALID constraint — targeted fix needed before migration' : ''}`);
const over = ['name_over_200', 'phone_over_40', 'email_over_254', 'message_over_5000', 'photos_over_20'].filter(k => lc[k] > 0);
INFO('history vs length limits', over.length ? `${over.map(k => `${k}=${lc[k]}`).join(', ')}: harmless in rev2 (limits apply to new public inserts only)` : 'no historical row exceeds the new limits');
INFO('volume', `last 10 min ${lc.created_last_10_min}, last hour ${lc.created_last_hour}, last 24 h ${lc.created_last_24h}, busiest day (90 d) ${lc.max_per_day_last_90d}`);
if (lc.max_per_day_last_90d == null) EVIDENCE('volume', 'busiest-day volume not collected');
else if ((lc.max_per_day_last_90d || 0) > 40) WARN('volume', 'busiest day exceeds 40: review the 80/day email cap and 150/h ceiling');
else PASS('limits vs real volume', `busiest day ${lc.max_per_day_last_90d} ≪ email cap 80/day and ceiling 150/h`);

// ---------- extensions, schemas, scheduling, secrets
const avail = Object.fromEntries((pf.extensions_available || []).map(e => [e.name, e]));
const installedNow = Object.fromEntries((pf.extensions_installed || []).map(e => [e.name, e]));
for (const e of ['pg_net', 'pg_cron', 'supabase_vault']) {
  if (pf.extensions_available == null) {
    if (installedNow[e]) PASS('extension', `${e} installed ${installedNow[e].version} (schema ${installedNow[e].schema})`);
    else EVIDENCE('extension', `${e}: not installed; availability NOT collected (pg_available_extensions) — not installed ≠ unavailable`);
  } else if (!avail[e]) BLOCK('extension', `${e} not available on this server`);
  else (avail[e].installed_version ? PASS : INFO)('extension', `${e} ${avail[e].installed_version ? 'installed ' + avail[e].installed_version : 'available ' + avail[e].default_version + ' (migration installs it)'}`);
}
const installed = Object.fromEntries((pf.extensions_installed || []).map(e => [e.name, e]));
if (installed.pg_net && installed.pg_net.schema !== 'extensions') INFO('pg_net schema', `installed in ${installed.pg_net.schema}; functions are in schema net either way`);
if (installed.pg_cron && installed.pg_cron.schema !== 'pg_catalog') INFO('pg_cron schema', `installed in ${installed.pg_cron.schema}`);
const schemas = pf.schemas || [];
(schemas.includes('vault') ? PASS : BLOCK)('Vault', schemas.includes('vault') ? 'schema vault present' : 'schema vault missing');
if (schemas.includes('private')) WARN('schema private', 'already exists: R1.2 adds objects to it and grants USAGE to anon/authenticated/service_role — review existing contents (functions listed below)');
const nc = pf.name_conflicts || {};
if (nc['public.lead_notifications']) BLOCK('name conflict', 'public.lead_notifications already exists (create table if not exists would keep a foreign shape)');
if (nc['private.r12_settings']) BLOCK('name conflict', 'private.r12_settings already exists');
if ((nc.r12_functions || []).length) BLOCK('name conflict', `r12_* functions already exist: ${nc.r12_functions.join(', ')}`);
if (!nc['public.lead_notifications'] && !nc['private.r12_settings'] && !(nc.r12_functions || []).length) PASS('name conflicts', 'none');
const vaultNames = pf.vault_secret_names || [];
const vaultClash = vaultNames.filter(n => ['lead_notify_url', 'lead_notify_secret'].includes(n));
(vaultClash.length ? WARN : PASS)('Vault names', vaultClash.length ? `already present: ${vaultClash.join(', ')} (activation would use them)` : `${vaultNames.length} existing secret name(s), no clash`);
const jobs = [...String(pf.cron_jobs_xml || '').matchAll(/<jobname>([^<]*)<\/jobname>/g)].map(m => m[1]);
INFO('pg_cron jobs', pf.cron_jobs_xml == null ? 'pg_cron not installed yet' : (jobs.join(', ') || 'none'));
if (jobs.includes('r1-2-lead-notification-sweep')) WARN('pg_cron', 'r1-2-lead-notification-sweep already scheduled');
if ((pf.http_triggers || []).length) WARN('HTTP triggers', `existing database webhooks: ${pf.http_triggers.map(t => `${t.table}/${t.trigger}`).join(', ')}`);
else PASS('HTTP triggers', 'no existing database webhooks');

// ---------- storage
const b = (pf.storage_buckets || [])[0];
if (!b) WARN('storage', 'bucket lead-photos not found');
else {
  (b.public ? BLOCK : PASS)('lead-photos', `public=${b.public}`);
  (b.file_size_limit ? PASS : WARN)('lead-photos size limit', b.file_size_limit ? `${b.file_size_limit} bytes` : 'no per-file size limit (remaining exhaustion surface; unchanged by R1.2)');
  (b.allowed_mime_types ? PASS : WARN)('lead-photos MIME types', b.allowed_mime_types ? b.allowed_mime_types.join(', ') : 'any type accepted (unchanged by R1.2)');
}
INFO('lead-photos objects', String(pf.storage_object_count_lead_photos));
for (const p of (pf.policies || []).filter(p => p.table.startsWith('storage.'))) INFO('storage policy', `${p.name} [${p.cmd}] roles=${roles(p).join('/')} using=${p.using ?? '—'} check=${p.check ?? '—'}`);

// ---------- functions and roles
for (const f of pf.functions || []) INFO('function', `${f.schema}.${f.name}(${f.args})${f.security_definer ? ' SECURITY DEFINER' : ''}`);
const needRoles = ['anon', 'authenticated', 'service_role'];
const haveRoles = pf.roles || [];
(needRoles.every(r => haveRoles.includes(r)) ? PASS : BLOCK)('roles', haveRoles.join(', '));
INFO('auth users', String(pf.auth_user_count));

// ---------- report
const order = { BLOCK: 0, EVIDENCE: 1, WARN: 2, PASS: 3, INFO: 4 };
findings.sort((a, b) => order[a.level] - order[b.level]);
const counts = Object.fromEntries(['BLOCK', 'EVIDENCE', 'WARN', 'PASS', 'INFO'].map(l => [l, findings.filter(f => f.level === l).length]));
const md = [`# R1.2 preflight compatibility report`, '',
  `Generated from preflight at ${pf.meta?.generated_at} (server ${pf.meta?.server_version}).`, '',
  `**BLOCK ${counts.BLOCK} · EVIDENCE ${counts.EVIDENCE} · WARN ${counts.WARN} · PASS ${counts.PASS} · INFO ${counts.INFO}**`, '',
  counts.BLOCK ? '**Migration is NOT compatible as written: resolve every BLOCK first.**' : counts.EVIDENCE ? '**No incompatibility found in the collected data, but evidence is missing: collect every EVIDENCE item before migration acceptance.**' : 'No blocking incompatibility found; all required evidence present.', '',
  '| Level | Area | Finding |', '|---|---|---|',
  ...findings.map(f => `| ${f.level} | ${f.area} | ${f.text.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`), ''].join('\n');
if (outPath) fs.writeFileSync(outPath, md);
console.log(md);
process.exit(counts.BLOCK ? 2 : counts.EVIDENCE ? 3 : 0);
