#!/usr/bin/env node
/**
 * Generate sitemap.xml for all public, indexable pages (core pages + city pages).
 *
 * <lastmod> is content-based: each page's HTML is hashed (line endings normalized)
 * and compared with data/sitemap-lastmod.json. Unchanged pages keep their previous
 * lastmod; changed or new pages get today's date (or SITEMAP_DATE=YYYY-MM-DD).
 * Re-running the script without page changes does NOT bump any dates.
 *
 * Excluded on purpose: /thank-you (noindex confirmation page) and /admin/* (private).
 * Run AFTER build-city-pages.mjs, as the last step before a release commit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const BASE = 'https://autobodysandiego.com';
const today = process.env.SITEMAP_DATE || new Date().toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error(`Bad SITEMAP_DATE: ${today}`);

const corePages = [
  { loc: '/', file: 'index.html', priority: '1.0', changefreq: 'weekly' },
  { loc: '/bumper-repair-san-diego', priority: '0.9', changefreq: 'monthly' },
  { loc: '/paint-repair-san-diego', priority: '0.9', changefreq: 'monthly' },
  { loc: '/collision-repair-san-diego', priority: '0.9', changefreq: 'monthly' },
  { loc: '/accident-repair-help-san-diego', priority: '0.9', changefreq: 'monthly' },
  { loc: '/insurance-auto-body-repair-san-diego', priority: '0.9', changefreq: 'monthly' },
  { loc: '/get-a-quote', priority: '0.85', changefreq: 'monthly' },
  { loc: '/service-areas', priority: '0.8', changefreq: 'monthly' },
  { loc: '/about', priority: '0.7', changefreq: 'monthly' },
  { loc: '/contact', priority: '0.7', changefreq: 'monthly' },
];

const cities = JSON.parse(fs.readFileSync(path.join(root, 'data', 'cities.json'), 'utf8'));
const cityPages = cities.map(c => ({
  loc: `/auto-body-repair-${c.slug}`,
  priority: '0.7',
  changefreq: 'monthly',
}));

const all = [...corePages, ...cityPages].map(p => ({ ...p, file: p.file || `${p.loc.slice(1)}.html` }));

const manifestPath = path.join(root, 'data', 'sitemap-lastmod.json');
const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
const nextManifest = {};
let changed = 0;

for (const p of all) {
  const filePath = path.join(root, p.file);
  if (!fs.existsSync(filePath)) throw new Error(`Sitemap page missing on disk: ${p.file}`);
  const html = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const sha256 = crypto.createHash('sha256').update(html).digest('hex');
  const prev = manifest[p.loc];
  const lastmod = prev && prev.sha256 === sha256 ? prev.lastmod : today;
  if (!prev || prev.sha256 !== sha256) changed++;
  p.lastmod = lastmod;
  nextManifest[p.loc] = { file: p.file, sha256, lastmod };
}

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${all
  .map(
    p => `  <url>
    <loc>${BASE}${p.loc}</loc>
    <lastmod>${p.lastmod}</lastmod>
    <changefreq>${p.changefreq}</changefreq>
    <priority>${p.priority}</priority>
  </url>`
  )
  .join('\n')}
</urlset>
`;

fs.writeFileSync(path.join(root, 'sitemap.xml'), xml, 'utf8');
fs.writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');
console.log(`Wrote sitemap.xml (${all.length} URLs; ${changed} with content changes dated ${today}; ${all.length - changed} kept their previous lastmod).`);
