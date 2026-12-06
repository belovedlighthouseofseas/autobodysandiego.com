# Release Baseline — R1 (Packages 01, 01A, 02, 03)

Snapshot of what the first consolidated release contains and what is known or unknown at release time. Generated from the source on 2026-12-05.

## Business information (owner-confirmed)

| Field | Value |
|---|---|
| Business | Auto Body Fix |
| Website | https://autobodysandiego.com/ (no `www`, no trailing slash, clean URLs) |
| Physical repair shop | 6580 Federal Blvd, Lemon Grove, CA 91945 |
| Phone (calls + texts) | (858) 239-9921 · `tel:+18582399921` · `sms:+18582399921` |
| Structured data | One `AutoBodyShop` entity, `@id` `https://autobodysandiego.com/#business` (homepage); service pages reference it as provider |
| Service areas (structured data) | San Diego, Lemon Grove |

## Homepage search presentation (approved)

- **Title:** Auto Body Repair San Diego | Auto Body Fix
- **Description:** Auto Body Fix provides auto body repair in San Diego for damaged panels, dents and impact damage. Contact us to discuss your repair and request an estimate.
- **H1:** Auto Body Repair in San Diego

## Public page inventory (29 pages: 28 indexable + thank-you)

| URL | Search assignment | Indexable | In sitemap | Title | H1 |
|---|---|---|---|---|---|
| /about | Brand / business identity | yes | yes | About Auto Body Fix \| Auto Body Repair in San Diego & Lemon Grove | The San Diego auto body website for Auto Body Fix. |
| /accident-repair-help-san-diego | Accident repair San Diego | yes | yes | Accident Repair Help San Diego — What to Do After a Car Accident \| Auto Body Fix | Just had an accident in San Diego? |
| /auto-body-repair-carlsbad | Local: auto body repair Carlsbad | yes | yes | Auto Body Repair Carlsbad — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Carlsbad |
| /auto-body-repair-chula-vista | Local: auto body repair Chula Vista | yes | yes | Auto Body Repair Chula Vista — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Chula Vista |
| /auto-body-repair-clairemont | Local: auto body repair Clairemont | yes | yes | Auto Body Repair Clairemont — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Clairemont |
| /auto-body-repair-downtown-san-diego | Local: auto body repair Downtown San Diego | yes | yes | Auto Body Repair Downtown San Diego — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Downtown San Diego |
| /auto-body-repair-el-cajon | Local: auto body repair El Cajon | yes | yes | Auto Body Repair El Cajon — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair El Cajon |
| /auto-body-repair-escondido | Local: auto body repair Escondido | yes | yes | Auto Body Repair Escondido — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Escondido |
| /auto-body-repair-kearny-mesa | Local: auto body repair Kearny Mesa | yes | yes | Auto Body Repair Kearny Mesa — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Kearny Mesa |
| /auto-body-repair-la-mesa | Local: auto body repair La Mesa | yes | yes | Auto Body Repair La Mesa — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair La Mesa |
| /auto-body-repair-lemon-grove | Auto body (shop) Lemon Grove — physical shop city | yes | yes | Auto Body Repair Lemon Grove — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Lemon Grove |
| /auto-body-repair-mira-mesa | Local: auto body repair Mira Mesa | yes | yes | Auto Body Repair Mira Mesa — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Mira Mesa |
| /auto-body-repair-mission-valley | Local: auto body repair Mission Valley | yes | yes | Auto Body Repair Mission Valley — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Mission Valley |
| /auto-body-repair-national-city | Local: auto body repair National City | yes | yes | Auto Body Repair National City — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair National City |
| /auto-body-repair-north-park | Local: auto body repair North Park | yes | yes | Auto Body Repair North Park — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair North Park |
| /auto-body-repair-oceanside | Local: auto body repair Oceanside | yes | yes | Auto Body Repair Oceanside — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Oceanside |
| /auto-body-repair-pacific-beach | Local: auto body repair Pacific Beach | yes | yes | Auto Body Repair Pacific Beach — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Pacific Beach |
| /auto-body-repair-poway | Local: auto body repair Poway | yes | yes | Auto Body Repair Poway — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Poway |
| /auto-body-repair-santee | Local: auto body repair Santee | yes | yes | Auto Body Repair Santee — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Santee |
| /auto-body-repair-spring-valley | Local: auto body repair Spring Valley | yes | yes | Auto Body Repair Spring Valley — Bumper, Paint, Collision \| Auto Body Fix | Auto Body Repair Spring Valley |
| /bumper-repair-san-diego | Bumper repair San Diego | yes | yes | Bumper Repair San Diego \| Scratches, Cracks, Scuffs & Paint Damage | Bumper Repair San Diego |
| /collision-repair-san-diego | Collision repair San Diego (exterior/impact damage; no frame/structural/ADAS targeting until confirmed) | yes | yes | Collision Repair San Diego \| Auto Body Repair After an Accident | Collision Repair in San Diego |
| /contact | Auto Body Fix contact / location (NAP page) | yes | yes | Contact Auto Body Fix \| Auto Body Repair in San Diego & Lemon Grove | Contact Auto Body Fix |
| /get-a-quote | Auto body estimate San Diego (conversion page) | yes | yes | Get an Auto Body Quote in San Diego \| Send Damage Photos | Request an Auto Body Repair Estimate |
| / | Auto body repair San Diego (primary); auto body San Diego; auto body shop San Diego; car body repair San Diego | yes | yes | Auto Body Repair San Diego \| Auto Body Fix | Auto Body Repair in San Diego |
| /insurance-auto-body-repair-san-diego | Insurance auto body repair San Diego | yes | yes | Insurance Auto Body Repair San Diego \| Claim & Estimate Help | Insurance Auto Body Repair Help San Diego |
| /paint-repair-san-diego | Auto paint repair San Diego | yes | yes | Paint Repair San Diego \| Scratches, Clear Coat & Car Paint Help | Paint Repair & Refinishing in San Diego |
| /service-areas | Service-area hub | yes | yes | Auto Body Repair Service Areas in San Diego County | Auto body repair for San Diego drivers. |
| /thank-you | — (noindex confirmation page) | no | no | Repair Request Received \| Auto Body Fix | Thank You for Contacting Auto Body Fix |

Geographic pages (18) are generated by `scripts/build-city-pages.mjs` from `templates/city.html` + `data/cities.json`. Only **Lemon Grove** (the shop's city) and **San Diego** are confirmed service areas. The other 16 city pages invite visitors to confirm availability. Keeping them is an owner decision for Package 05.

## Unresolved business facts (not published; do not invent)

- Opening hours
- Copyright holder (footer still reads "© AutoBody San Diego")
- Coverage beyond San Diego and Lemon Grove
- Frame, structural and ADAS capabilities
- Pricing and typical repair durations (all specific ranges were removed in Package 03)
- Google Business Profile listing (must match the name, address and phone above exactly; not linked)
- Whether the Vercel plan records custom analytics events
- Whether the FormSubmit recipient is activated (quote fallback and contact form)

## Local technical measurements (lab, not field data)

Chrome headless, cold cache, no throttling, local static server with clean URLs, Google Fonts over the internet, 3 runs, medians:

| Metric | Package 02 | R1 (Package 03) |
|---|---|---|
| CLS, homepage @1024px | 0.221 | 0.0007 |
| Worst CLS, 6 pages × 6 widths | 0.221 | 0.0016 |
| Typical page weight | ~941 KB | ~237 KB |
| Image bytes per page | 775 KB | 68 KB |

These are laboratory values. Real-user Core Web Vitals come from Search Console / CrUX after release.

## Analytics

See `docs/analytics-event-register.md`. **Saved `leads` rows are the authoritative received-inquiry records.**

## Search Console

**No Search Console access was available while preparing R1.** No rankings, impressions, clicks or search volumes are claimed anywhere in this project.

### Post-release Search Console checklist

1. Confirm the `https://autobodysandiego.com` property (domain property preferred) is verified.
2. Submit `https://autobodysandiego.com/sitemap.xml`; confirm 28 URLs are discovered and none report errors.
3. URL Inspection → live test on `/`, `/contact`, `/get-a-quote`, `/bumper-repair-san-diego`, `/auto-body-repair-lemon-grove`: check the rendered HTML has the new header/footer, and that Google's chosen canonical matches the declared one.
4. Request indexing for `/`, `/contact`, the 5 service pages and `/auto-body-repair-lemon-grove`.
5. URL Inspection on `/thank-you`: expect "Excluded by 'noindex' tag" (it is no longer robots-blocked).
6. Rich Results Test on `/` (AutoBodyShop, FAQPage) and one service page (Service, FAQPage). Note that FAQ rich results are restricted by Google; eligibility is not guaranteed even with valid markup.
7. Check `http://`, `www.` and `/about.html` / `/about/` variants all reach the canonical URL in one redirect.
8. After 2–4 weeks: Pages report (indexed vs. not), Core Web Vitals (field CLS should stay under 0.1), and Performance by query/page as the first real search baseline.
9. Compare `leads` rows against `quote_form_submitted` events for the same period; they should match closely.
