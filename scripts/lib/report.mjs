// Renders the capture + findings as Markdown. report.json keeps everything; this file is
// what a human (or Claude) reads first, so it leads with findings and cites hit numbers.
import { decodeGcs } from './vendors.mjs';

const VENDOR_NAMES = {
  ga4: 'GA4', ua: 'Universal Analytics', 'google-ads': 'Google Ads', 'google-tag': 'Google tag', gtm: 'GTM',
  meta: 'Meta Pixel', tiktok: 'TikTok', clarity: 'Microsoft Clarity', posthog: 'PostHog',
  'microsoft-ads': 'Microsoft Ads (UET)', linkedin: 'LinkedIn', pinterest: 'Pinterest', snapchat: 'Snapchat',
  'x-twitter': 'X (Twitter)', reddit: 'Reddit', hotjar: 'Hotjar', segment: 'Segment', amplitude: 'Amplitude',
  mixpanel: 'Mixpanel', adobe: 'Adobe', plausible: 'Plausible', floodlight: 'Floodlight',
};
const name = (v) => VENDOR_NAMES[v] || v;
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;

export function renderMarkdown(cap, findings) {
  const L = [];
  const counts = Object.fromEntries(['high', 'medium', 'low', 'info'].map((s) => [s, findings.filter((f) => f.severity === s).length]));
  const measurement = cap.hits.filter((h) => h.kind === 'hit');

  L.push(`# Tracking audit: ${cap.finalUrl || cap.url}`, '');
  L.push('> Graded by the network: every finding cites the captured hits (`#n`) that prove it. Nothing here is inferred from reading source code alone.', '');
  L.push(`- Captured: ${cap.startedAt} with ${cap.browser} (headless, regular Chrome user agent)`);
  L.push(`- Phases: ${cap.phases.map((p) => `${p.name} (${sec(p.t)})`).join(' -> ')}`);
  L.push(`- Measurement hits: ${measurement.length} · other tracking requests (loaders, config, mirrors): ${cap.hits.length - measurement.length}`);
  if (cap.options.dryRun) L.push('- Dry run: measurement hits were answered locally and never reached the vendors.');
  if (cap.options.localHtml) L.push(`- Page HTML served from local file \`${cap.options.localHtml}\` instead of the live site.`);
  if (cap.errors?.length) L.push(`- Capture warnings: ${cap.errors.map(esc).join('; ')}`);
  L.push('', `**Verdict:** ${counts.high} high · ${counts.medium} medium · ${counts.low} low · ${counts.info} info`, '');

  L.push('## Findings', '');
  if (!findings.length) L.push('No issues detected in this session. See limitations at the end.', '');
  for (const f of findings) {
    L.push(`### ${f.severity.toUpperCase()}: ${f.title}`, '');
    const ev = f.evidence || [];
    for (const e of ev.slice(0, 12)) L.push(`- Evidence: ${e}`);
    if (ev.length > 12) L.push(`- Evidence: ...and ${ev.length - 12} more (report.json)`);
    for (const s of f.sources || []) L.push(`- Configured in: ${s}`);
    if (f.note) L.push(`- Note: ${f.note}`);
    if (f.fix) L.push(`- Fix: ${f.fix}`);
    if (f.verify) L.push(`- Verify: ${f.verify}`);
    L.push('');
  }

  L.push('## What fired', '');
  const inv = new Map();
  for (const h of cap.hits) {
    if (!h.id && h.kind !== 'hit') continue;
    const key = `${h.vendor}|${h.id || '(no id)'}`;
    const row = inv.get(key) || { vendor: h.vendor, id: h.id || '(no id)', events: new Map(), kinds: new Set(), hosts: new Set() };
    row.kinds.add(h.kind);
    row.hosts.add(h.host);
    if (h.kind === 'hit') row.events.set(h.event || '(hit)', (row.events.get(h.event || '(hit)') || 0) + 1);
    inv.set(key, row);
  }
  if (inv.size) {
    L.push('| Vendor | ID | Events (count) | Seen as | Endpoint host |', '|---|---|---|---|---|');
    for (const r of [...inv.values()].sort((a, b) => a.vendor.localeCompare(b.vendor))) {
      const ev = [...r.events].map(([e, n]) => `${e} x${n}`).join(', ') || '-';
      L.push(`| ${name(r.vendor)} | \`${esc(r.id)}\` | ${esc(ev)} | ${[...r.kinds].join(', ')} | ${[...r.hosts].join(', ')} |`);
    }
  } else {
    L.push('No requests to known measurement endpoints were captured.');
  }
  L.push('');

  if (cap.containers?.length) {
    L.push('## GTM containers', '');
    for (const c of cap.containers) L.push(...renderContainer(c, { full: false }));
  }

  L.push('## Consent and page state', '');
  L.push(`- Consent platform detected: ${cap.runtime?.cmp?.length ? cap.runtime.cmp.join(', ') : 'none detected'}`);
  if (cap.options.consent === 'accept') L.push(`- Accept click: ${cap.runtime?.consentClicked ? `clicked ${esc(cap.runtime.consentClicked)}` : 'no accept button found'}`);
  if (cap.runtime?.googleConsent) L.push(`- Google Consent Mode state (google_tag_data): ${esc(JSON.stringify(cap.runtime.googleConsent))}`);
  else if (cap.runtime?.googleConsent === null) L.push('- Google Consent Mode: not configured (the Google tag is present but no consent default or update was set)');
  const gcs = [...new Set(cap.hits.filter((h) => h.vendor === 'ga4' && h.params?.gcs).map((h) => `${h.params.gcs} (${Object.entries(decodeGcs(h.params.gcs) || {}).map(([k, v]) => `${k}=${v}`).join(', ')})`))];
  if (gcs.length) L.push(`- GA4 gcs values seen: ${gcs.join('; ')}`);
  L.push(`- Cookies set: ${cap.cookies.length ? cap.cookies.join(', ') : 'none'}`);
  if (cap.runtime?.fbqPixels?.length) L.push(`- fbq.getState() pixels: ${cap.runtime.fbqPixels.join(', ')} (fbevents de-duplicates init, so count hits, not this list)`);
  if (cap.runtime?.dataLayerEvents?.length) L.push(`- dataLayer pushes: ${cap.runtime.dataLayerEvents.map((e) => `\`${esc(e)}\``).join(', ')}`);
  const served = cap.html?.served?.counts;
  if (served) L.push(`- Served HTML contains: ${served.gtmSnippet} GTM snippet(s), ${served.gtagConfig} gtag("config"), ${served.fbqInit} fbq("init"), ${served.fbqTrackPageView} fbq("track","PageView")`);
  const warn = cap.console.filter((c) => /pixel|gtag|gtm|tiktok|posthog|clarity|analytics/i.test(c.text));
  for (const w of warn.slice(0, 10)) L.push(`- Console ${w.type}: ${esc(w.text.slice(0, 200))}`);
  L.push('');

  L.push('## Hit log', '');
  const rows = cap.hits.filter((h) => h.kind !== 'loader');
  L.push('| # | t | Phase | Vendor | Kind | ID | Event | event_id | Status | Endpoint |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const h of rows.slice(0, 250)) {
    let path = h.url;
    try { const u = new URL(h.url); path = u.hostname + u.pathname; } catch { /* keep raw */ }
    L.push(`| ${h.n} | ${sec(h.t)} | ${h.phase} | ${name(h.vendor)} | ${h.kind} | ${esc(h.id || '')} | ${esc(h.event || '')} | ${esc(h.eventId || '')} | ${h.failure ? esc(h.failure) : h.status ?? ''} | ${esc(path.slice(0, 80))} |`);
  }
  if (rows.length > 250) L.push('', `(${rows.length - 250} more rows in report.json)`);
  L.push('');

  L.push('## Limitations of this run', '');
  L.push('- One headless session from one location. Geo-targeted consent, A/B tests and bot defences can change what fires.');
  L.push('- Server-side traffic (Conversions API, Events API, Measurement Protocol, what a server container forwards) is invisible from the browser.');
  L.push('- Events behind logins, carts or forms only show up if the run performs those steps (`--click`).');
  L.push('- Whether GA4 custom parameters are registered as dimensions, and whether Meta de-duplicates, needs the vendor admin APIs/UI; the report tells you what to check.');
  return L.join('\n') + '\n';
}

const MEASUREMENT_VENDORS = new Set(['ga4', 'ua', 'google-ads', 'google-tag', 'meta', 'tiktok', 'clarity', 'posthog', 'microsoft-ads', 'linkedin', 'pinterest', 'floodlight', 'hotjar']);

/**
 * Markdown lines for one parsed container. `full: false` keeps only tags that carry a
 * measurement ID or belong to a measurement vendor (big containers have hundreds of tags);
 * `vendor` filters to one vendor.
 */
export function renderContainer(c, { full = true, vendor, only } = {}) {
  const L = [];
  if (!c.ok) return [`### ${c.id}: not parsed (HTTP ${c.status}${c.error ? `, ${esc(c.error)}` : ''})`, ''];
  L.push(`### ${c.id} (version ${c.version}, downloaded fresh at ${c.fetchedAt})`, '');
  const byVendor = {};
  for (const t of c.tags) byVendor[t.vendor] = (byVendor[t.vendor] || 0) + 1;
  L.push(`${c.tags.length} tags (${c.paused} paused), ${c.listeners} auto-event listeners. By vendor: ${Object.entries(byVendor).sort((a, b) => b[1] - a[1]).map(([v, k]) => `${name(v)} ${k}`).join(', ')}.`, '');
  L.push(`dataLayer events it reacts to: ${c.listenedEvents.length ? c.listenedEvents.map((e) => `\`${esc(e)}\``).join(', ') : 'none (built-in triggers only)'}.`, '');
  const ids = Object.entries(c.ids || {}).map(([k, v]) => `${k}: ${v.join(', ')}`);
  if (ids.length) L.push(`IDs referenced by active tags: ${ids.join(' · ')}.`, '');
  let tags = only || c.tags.filter((t) => (vendor ? t.vendor === vendor : true));
  if (!full) tags = tags.filter((t) => Object.keys(t.ids).length || MEASUREMENT_VENDORS.has(t.vendor));
  const cap = full ? Infinity : 80;
  L.push('| Index | tag_id | Type | Vendor | IDs | Event | Fires on | Once | Notes |', '|---|---|---|---|---|---|---|---|---|');
  for (const t of tags.slice(0, cap)) {
    const tid = Object.values(t.ids).flat().join(', ');
    L.push(`| ${t.index} | ${t.tagId ?? ''} | ${esc(t.type)}${t.name ? ` "${esc(t.name)}"` : ''} | ${name(t.vendor)} | ${esc(tid)} | ${esc(t.event || '')} | ${esc(t.paused ? '(paused)' : t.firing.join(' / ') || 'no trigger')}${t.blocking.length ? ` · blocked by ${esc(t.blocking.join(' / '))}` : ''} | ${t.once} | ${esc(t.notes.join('; '))} |`);
  }
  const hidden = c.tags.length - Math.min(tags.length, cap);
  if (hidden > 0 && !only) L.push('', `${hidden} more tag(s) not shown${full ? '' : ' (no measurement ID or non-measurement vendor)'}; all of them are in report.json, or run scripts/inspect-gtm.mjs ${c.id}.`);
  L.push('');
  return L;
}

/** Short stdout summary so the calling agent does not need to read the whole report. */
export function renderSummary(cap, findings, outDir) {
  const lines = [];
  const vendors = [...new Set(cap.hits.filter((h) => h.kind === 'hit').map((h) => name(h.vendor)))];
  lines.push(`Audited ${cap.finalUrl || cap.url}`);
  lines.push(`Vendors with hits: ${vendors.join(', ') || 'none'}`);
  lines.push(`GTM containers: ${(cap.containers || []).map((c) => `${c.id}${c.ok ? ` v${c.version} (${c.tags.length} tags)` : ` HTTP ${c.status}`}`).join(', ') || 'none'}`);
  lines.push(`Findings: ${['high', 'medium', 'low', 'info'].map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`).join(', ')}`);
  for (const f of findings.filter((x) => x.severity !== 'info')) lines.push(`  [${f.severity.toUpperCase()}] ${f.title}`);
  lines.push(`Report: ${outDir}/report.md`);
  lines.push(`Data:   ${outDir}/report.json`);
  return lines.join('\n');
}
