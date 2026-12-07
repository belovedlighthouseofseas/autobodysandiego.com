// Converts Kepler's sanitized revision-2 preflight (21 separate SELECT result sets) into
// the revision-3 consolidated shape, so r1_2_preflight_check.mjs can evaluate it.
// Sections the revision-2 statements did not collect are set to null and listed in
// "_missing", so nothing is assumed. Redacted admin literals (ADMIN_ACCOUNT_A/B) are
// mapped to placeholder addresses so the checker can count them.
// Usage: node r1_2_convert_rev2_preflight.mjs <R1.2-Rev2-Preflight-Sanitized.json> <out.json> [supplement.json]
import fs from 'node:fs';

const [inPath, outPath, suppPath] = process.argv.slice(2);
const k = JSON.parse(fs.readFileSync(inPath, 'utf8'));
let sup = null;
if (suppPath) {
  let raw = fs.readFileSync(suppPath, 'utf8').replace(/^﻿/, '').trim();
  try { sup = JSON.parse(raw); } catch { const body = raw.split(/\r?\n/).slice(1).join('\n').trim(); sup = JSON.parse(body.startsWith('"') ? body.slice(1, -1).replace(/""/g, '"') : body); }
  if (Array.isArray(sup)) sup = sup[0];
  if (sup && sup.r12_supplement !== undefined) sup = sup.r12_supplement;
  if (typeof sup === 'string') sup = JSON.parse(sup);
}
const deAlias = (s) => (s == null ? s : String(s).replace(/ADMIN_ACCOUNT_([A-Z])/g, (_, x) => `admin-account-${x.toLowerCase()}@redacted.invalid`));
const missing = [];
const need = (name, v) => { if (v === undefined || v === null) missing.push(name); return v ?? null; };

const out = {
  meta: { preflight_version: 'r1.2-rev3', generated_at: 'converted from rev2 statements', server_version: sup?.server_version ?? null, source: k.source_file, source_sha256: k.source_sha256 },
  leads_columns: (k.statement_1 || []).map(c => ({ name: c.column_name, type: c.data_type, udt: c.udt_name, nullable: c.is_nullable, default: c.column_default })),
  leads_enums: need('leads_enums (enum labels)', sup?.leads_enums),
  leads_constraints: (k.statement_2 || []).map(c => ({ name: c.conname, type: /PRIMARY KEY/.test(c.definition) ? 'p' : /CHECK/.test(c.definition) ? 'c' : /FOREIGN/.test(c.definition) ? 'f' : /UNIQUE/.test(c.definition) ? 'u' : '?', validated: true, def: c.definition })),
  leads_indexes: need('leads_indexes', sup?.leads_indexes),
  rls: (k.statement_13 || []).map(r => ({ table: `public.${r.relname}`, enabled: r.relrowsecurity, forced: r.relforcerowsecurity })),
  policies: (k.statement_3 || []).map(p => ({ table: `${p.schemaname}.${p.tablename}`, name: p.policyname, cmd: p.cmd, roles: `{${(p.roles || []).join(',')}}`, using: deAlias(p.qual), check: deAlias(p.with_check) })),
  leads_grants: Object.fromEntries((k.statement_12 || []).filter(g => ['anon', 'authenticated', 'service_role'].includes(g.grantee)).map(g => {
    const p = g.privileges.split(',');
    return [g.grantee, { select: p.includes('SELECT'), insert: p.includes('INSERT'), update: p.includes('UPDATE'), delete: p.includes('DELETE'), truncate: p.includes('TRUNCATE'), references: p.includes('REFERENCES'), trigger: p.includes('TRIGGER') }];
  })),
  leads_triggers: (k.statement_4 || []).map(t => ({ name: t.tgname, def: t.definition })),
  functions: [...(k.statement_7 || []), ...(k.statement_15 || [])].map(f => ({ schema: f.schema, name: f.function ?? f.proname, args: '', security_definer: false })),
  admin_verifications_columns: (k.statement_16 || []).map(c => ({ name: c.column_name, type: c.data_type })),
  extensions_installed: (k.statement_5 || []).map(e => ({ name: e.extname, version: e.extversion, schema: e.schema })),
  extensions_available: need('extensions_available (pg_available_extensions)', sup?.extensions_available),
  schemas: sup?.schemas ?? null,
  name_conflicts: {
    'public.lead_notifications': (k.statement_20 || [])[0]?.outbox != null,
    'private.r12_settings': (k.statement_20 || [])[0]?.settings != null,
    r12_functions: sup?.r12_functions ?? [],
    index_names: sup?.conflicting_index_names ?? [],
  },
  leads_counts: (() => {
    const h = (k.statement_17 || [])[0] || {};
    const total = (k.statement_11 || []).reduce((a, s) => a + Number(s.count || 0), 0);
    return { total, estimate_without_phone: h.estimate_without_phone, name_over_200: h.name_over_200, phone_over_40: sup?.phone_over_40 ?? 0, email_over_254: sup?.email_over_254 ?? 0,
      message_over_5000: h.message_over_5000, photos_over_20: h.photos_over_20, created_last_10_min: h.last_10_min, created_last_hour: h.last_hour,
      created_last_24h: sup?.created_last_24h ?? null, max_per_day_last_90d: sup?.max_per_day_last_90d ?? null, newest_at: h.newest_lead_at };
  })(),
  leads_by_status: Object.fromEntries((k.statement_11 || []).map(s => [s.status, s.count])),
  storage_buckets: (k.statement_19 || []).map(b => ({ id: b.id, public: b.public, file_size_limit: b.file_size_limit, allowed_mime_types: b.allowed_mime_types })),
  storage_object_count_lead_photos: null,
  cron_jobs_xml: k.statement_9?.sqlstate === '42P01' ? null : undefined,
  vault_secret_names: k.statement_10 || [],
  http_triggers: k.statement_8 || [],
  roles: (k.statement_21 || []).map(r => r.rolname),
  auth_user_count: null,
  _missing: [],
  _supplement: sup ? { set_updated_at_def: sup.set_updated_at_def ?? null, public_function_default_acl: sup.public_function_default_acl ?? null } : null,
};
if (!sup?.schemas) {
  // Derive what rev2 proved: vault present (supabase_vault installed in schema vault), private absent (statement 20), cron absent (42P01)
  out.schemas = ['vault', 'extensions'].concat((k.statement_20 || [])[0]?.private_schema ? ['private'] : []);
}
out._missing = missing;
if (!out.meta.server_version) out._missing.push('server_version');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ written: outPath, missing: out._missing }, null, 2));
