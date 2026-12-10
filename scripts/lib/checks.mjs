// Turns a capture (decoded hits + GTM inventory + page evidence) into findings.
// Rule of thumb: a finding is HIGH only when the network proves data is wrong right now.
import { META_AUTOMATIC_EVENTS, META_CONVERSION_EVENTS, TIKTOK_CONVERSION_EVENTS, decodeGcs, ga4CustomParams } from './vendors.mjs';

export const SEVERITY_ORDER = ['high', 'medium', 'low', 'info'];

const ref = (hits) => hits.map((h) => `#${h.n}`).join(', ');
// Hits are compared within a segment: the page itself (load, consent, scroll, unload) or one
// click. Two Purchases from one click are a duplicate; one per click from two clicks are not.
const segment = (h) => (h.phase.startsWith('click') ? h.phase : 'page');

/**
 * Where is this ID configured? With `event`, only tags that can send that event are listed
 * (a GA4 property can have hundreds of event tags; only the ones that matter are useful).
 */
function sourcesFor(kind, id, cap, event) {
  const out = [];
  if (cap.html?.served?.ids?.[kind]?.includes(id)) {
    const calls = Object.entries(cap.html.served.calls || {})
      .filter(([k]) => (kind === 'ga4' && k === `gtag config ${id}`) || (kind === 'meta' && (k === `fbq init ${id}` || (event && k === `fbq track ${event}`))) || (event && k === `gtag event ${event}`))
      .map(([k, n]) => `${k.replace(/^(fbq|gtag) (\w+) (.+)$/, "$1('$2','$3')")} x${n}`);
    out.push(`hard-coded in the page HTML as served by the site${calls.length ? ` (${calls.join(', ')})` : ''}`);
  }
  else if (cap.html?.rendered?.ids?.[kind]?.includes(id)) out.push('injected into the DOM at runtime (by GTM or another script)');
  const tags = [];
  for (const c of cap.containers || []) {
    if (!c.ok) continue;
    for (const t of c.tags) if (!t.paused && t.ids?.[kind]?.includes(id)) tags.push({ c, t });
  }
  let relevant = event ? tags.filter(({ t }) => tagSends(t, kind, event)) : tags;
  if (event && !relevant.length) relevant = tags;
  for (const { c, t } of relevant.slice(0, 8)) {
    out.push(`${c.id} tag index ${t.index} (tag_id ${t.tagId}, ${t.type}${t.name ? ` "${t.name}"` : ''}${t.event ? `, event "${t.event}"` : ''}) fires on: ${t.firing.join(' | ') || 'no trigger'}; ${t.once}`);
  }
  if (relevant.length > 8) out.push(`...and ${relevant.length - 8} more tags (see the GTM section)`);
  return out;
}

function tagSends(t, kind, ev) {
  const e = (t.event || '').toLowerCase();
  if (e === ev.toLowerCase() || e.includes('{{')) return true; // exact, or name taken from a variable
  if (kind === 'ga4' && ev === 'page_view') return /Google tag|GA4 Configuration/.test(t.type) && !t.notes.includes('send_page_view: false');
  if (kind === 'meta') return t.notes.some((n) => n.startsWith('fbq track:') && n.split(/[:,]\s*/).includes(ev));
  return false;
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) {
    const k = keyFn(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

export function runChecks(cap) {
  const F = [];
  const add = (f) => F.push(f);
  const hits = cap.hits.filter((h) => h.kind === 'hit');
  const byVendor = (v) => hits.filter((h) => h.vendor === v);
  const auditCmd = `re-run the audit on ${cap.url}`;

  // ---------------------------------------------------------------- Meta Pixel
  const meta = byVendor('meta');
  const dupWarnings = cap.console.filter((c) => /Duplicate Pixel ID/i.test(c.text));
  let pageViewDoubled = false;
  for (const [key, group] of groupBy(meta.filter((h) => !META_AUTOMATIC_EVENTS.has(h.event)), (h) => `${h.id}|${h.event}|${h.params?.dl || ''}|${segment(h)}`)) {
    if (group.length < 2) continue;
    const [id, ev] = key.split('|');
    if (ev === 'PageView') pageViewDoubled = true;
    add({
      id: 'meta-duplicate-event',
      severity: ev === 'PageView' || META_CONVERSION_EVENTS.has(ev) ? 'high' : 'medium',
      vendor: 'meta',
      title: `Meta Pixel ${id}: "${ev}" sent ${group.length}x ${segment(group[0]) === 'page' ? 'on one page load' : `from one action (${group[0].phase})`}`,
      evidence: [`hits ${ref(group)} (same pixel, same event, same dl)`, ...(ev === 'PageView' ? dupWarnings.map((w) => `console: ${w.text.slice(0, 160)}`) : [])],
      sources: sourcesFor('meta', id, cap, ev),
      fix: `Keep exactly one place that runs fbq('track','${ev}') for this pixel. Usual culprits: base code both hard-coded and in GTM, two GTM tags with the same pixel, or a tag set to fire "${ev === 'PageView' ? 'per event' : 'unlimited'}" on several triggers. A duplicated fbq('init') alone is harmless (fbevents de-duplicates init); a duplicated track is what inflates Events Manager.`,
      verify: `${auditCmd}; expect exactly 1 "${ev}" hit for pixel ${id}.`,
    });
  }
  if (dupWarnings.length && !pageViewDoubled) {
    add({
      id: 'meta-duplicate-init',
      severity: 'low',
      vendor: 'meta',
      title: 'Meta "Duplicate Pixel ID" warning, but PageView is not doubled',
      evidence: [...dupWarnings.map((w) => `console: ${w.text.slice(0, 160)}`), 'exactly one PageView per pixel reached the network'],
      sources: (cap.containers || []).flatMap((c) => (c.tags || []).filter((t) => t.notes.some((n) => n.startsWith('re-initialises'))).map((t) => `${c.id} tag index ${t.index} (tag_id ${t.tagId}): ${t.notes[0]}`)),
      fix: 'fbq("init") runs more than once (often inside every event tag). Cosmetic: fbevents ignores the repeat. Clean up by keeping init only in the base tag.',
      verify: `${auditCmd}; the console warning should disappear.`,
    });
  }
  const noEid = meta.filter((h) => META_CONVERSION_EVENTS.has(h.event) && !h.eventId);
  if (noEid.length) {
    add({
      id: 'meta-no-event-id',
      severity: 'medium',
      vendor: 'meta',
      title: `Meta conversion events without event_id (${[...new Set(noEid.map((h) => h.event))].join(', ')})`,
      evidence: [`hits ${ref(noEid)} have no eid parameter`],
      fix: 'Pass a unique eventID (fbq("track", ev, data, {eventID})) and send the same id from your Conversions API. Without it Meta cannot de-duplicate browser vs server, so any server source (yours, a platform integration, or Meta\'s automatic CAPI) double counts.',
      verify: `${auditCmd} with a --click that triggers the event; every conversion hit should carry eid.`,
    });
  }
  for (const h of meta.filter((x) => x.event === 'Purchase')) {
    const p = h.params || {};
    if (!p['cd[value]'] || !p['cd[currency]']) {
      add({ id: 'meta-purchase-incomplete', severity: 'high', vendor: 'meta', title: `Meta Purchase without value/currency (pixel ${h.id})`, evidence: [`hit #${h.n}`], fix: 'Send value and currency (ISO 4217) with every Purchase.', verify: auditCmd });
    }
  }
  const metaConfigs = cap.hits.filter((h) => h.vendor === 'meta' && h.kind === 'config');
  const metaHitIds = new Set(meta.map((h) => h.id));
  for (const c of metaConfigs) {
    if (!metaHitIds.has(c.id)) {
      add({
        id: 'meta-initialised-no-events',
        severity: 'medium',
        vendor: 'meta',
        title: `Meta Pixel ${c.id} initialised but sent no events`,
        evidence: [`config request #${c.n}, zero /tr hits for this pixel`],
        fix: 'Check consent gating (fbq("consent","revoke") until accepted), a blocked trigger, or a pixel that is loaded but never tracked. Re-run with --consent accept to tell them apart.',
        verify: `${auditCmd} --consent accept`,
      });
    }
  }
  if (metaHitIds.size > 1) {
    add({ id: 'meta-multiple-pixels', severity: 'info', vendor: 'meta', title: `${metaHitIds.size} Meta pixels receive events`, evidence: [...metaHitIds].map((id) => `${id}: ${meta.filter((h) => h.id === id).map((h) => h.event).join(', ')}`), fix: 'Confirm every pixel is still owned and used. Old agency pixels are a common leftover.' });
  }

  // ---------------------------------------------------------------- GA4
  const ga4 = byVendor('ga4');
  for (const [key, group] of groupBy(ga4.filter((h) => h.event === 'page_view'), (h) => `${h.id}|${h.params?.dl || ''}|${segment(h)}`)) {
    if (group.length < 2) continue;
    const [id] = key.split('|');
    add({
      id: 'ga4-duplicate-page-view',
      severity: 'high',
      vendor: 'ga4',
      title: `GA4 ${id}: page_view sent ${group.length}x on one page load`,
      evidence: [`hits ${ref(group)} (same measurement ID, same dl)`],
      sources: sourcesFor('ga4', id, cap, 'page_view'),
      fix: 'Load the Google tag for this ID once. If it is both hard-coded (gtag config) and in GTM, remove one; if GTM also has a GA4 Event tag named page_view, set send_page_view:false on the Google tag or drop that event tag.',
      verify: `${auditCmd}; expect one page_view per page load for ${id}.`,
    });
  }
  // Same event + same event parameters within 1s. Batched hits share a timestamp, so the
  // parameters are what tell a real duplicate (25% / 25%) from a series (25% / 50%).
  const signature = (h) => Object.entries(h.params || {}).filter(([k]) => /^(ep|epn)\.|^pr\d+$|^cu$/.test(k)).sort().map(([k, v]) => `${k}=${v}`).join('&');
  for (const [, group] of groupBy(ga4.filter((h) => h.event && !['page_view', 'user_engagement', 'scroll'].includes(h.event)), (h) => `${h.id}|${h.event}|${h.params?.dl || ''}|${segment(h)}|${signature(h)}`)) {
    const close = group.filter((h, i) => i > 0 && h.t - group[i - 1].t < 1000);
    if (!close.length) continue;
    add({ id: 'ga4-duplicate-event', severity: 'medium', vendor: 'ga4', title: `GA4 ${group[0].id}: "${group[0].event}" sent twice within 1s`, evidence: [`hits ${ref(group)}`], sources: sourcesFor('ga4', group[0].id, cap, group[0].event), fix: 'Two tags or two dataLayer pushes produce the same event. Keep one.', verify: auditCmd });
  }
  const ga4Ids = [...new Set(ga4.map((h) => h.id))];
  if (ga4Ids.length > 1) {
    add({ id: 'ga4-multiple-properties', severity: 'info', vendor: 'ga4', title: `Hits go to ${ga4Ids.length} GA4 measurement IDs`, evidence: ga4Ids.map((id) => `${id}: ${ga4.filter((h) => h.id === id).length} events`), fix: 'Fine if intentional (e.g. a roll-up property). Otherwise it is a leftover that splits or doubles data.' });
  }
  const consentStates = ga4.map((h) => ({ h, c: decodeGcs(h.params?.gcs) })).filter((x) => x.c);
  const denied = consentStates.filter((x) => x.c.analytics_storage === 'denied');
  if (denied.length) {
    const afterAccept = denied.filter((x) => x.h.phase !== 'load');
    const accepted = cap.options.consent === 'accept' && cap.runtime?.consentClicked;
    add({
      id: 'ga4-consent-denied',
      severity: accepted && afterAccept.length ? 'medium' : 'info',
      vendor: 'ga4',
      title: accepted && afterAccept.length ? 'GA4 still reports analytics_storage=denied after accepting the banner' : 'GA4 hits sent with analytics_storage=denied (Consent Mode)',
      evidence: [`hits ${ref(denied.map((x) => x.h))} carry gcs=${[...new Set(denied.map((x) => x.h.params.gcs))].join('/')}`, cap.runtime?.googleConsent ? `google_tag_data consent: ${JSON.stringify(cap.runtime.googleConsent)}` : ''].filter(Boolean),
      fix: accepted && afterAccept.length
        ? 'The CMP is not sending gtag("consent","update",...) or sends it to a different dataLayer. Check the CMP\'s Google Consent Mode integration and that the update fires before GA4 tags.'
        : 'Expected before consent: GA4 sends cookieless pings that are modelled, not counted as users. Re-run with --consent accept to confirm the update path works.',
      verify: `${auditCmd} --consent accept; hits after consent should carry gcs=G111 (or G101).`,
    });
  }
  const analyticsGranted = ga4.filter((h) => { const c = decodeGcs(h.params?.gcs); return !c || c.analytics_storage === 'granted'; });
  if (analyticsGranted.length && !cap.cookies.some((c) => c === '_ga' || c.startsWith('_ga_'))) {
    add({ id: 'ga4-no-cookie', severity: 'medium', vendor: 'ga4', title: 'GA4 sends hits with storage granted but no _ga cookie was written', evidence: [`hits ${ref(analyticsGranted.slice(0, 5))}`, `cookies present: ${cap.cookies.join(', ') || 'none'}`], fix: 'The client ID will not persist across pages, so every page looks like a new user. Check cookie_domain/cookie_flags, a server-side tagging setup that should set the cookie, or a script deleting cookies.', verify: auditCmd });
  }
  const dbg = ga4.filter((h) => h.params?._dbg === '1' || h.params?.['ep.debug_mode'] === 'true' || h.params?.['epn.debug_mode'] === '1');
  if (dbg.length) {
    add({ id: 'ga4-debug-mode', severity: 'medium', vendor: 'ga4', title: 'GA4 debug_mode is on in production', evidence: [`hits ${ref(dbg)}`], fix: 'Remove debug_mode / the GTM preview flag from production tags. Debug traffic floods DebugView and is dropped by a "Developer traffic" data filter.', verify: auditCmd });
  }
  const custom = new Map();
  for (const h of ga4) for (const p of ga4CustomParams(h.params)) custom.set(`${p.scope}:${p.name}`, { ...p, event: h.event, id: h.id });
  if (custom.size) {
    const ids = [...new Set([...custom.values()].map((p) => p.id))];
    add({
      id: 'ga4-custom-params',
      severity: 'info',
      vendor: 'ga4',
      title: `${custom.size} custom GA4 parameters observed: confirm each is registered as a custom dimension`,
      evidence: [...custom.values()].map((p) => `${p.scope.toLowerCase()} param "${p.name}" (on ${p.event}, ${p.id})`),
      fix: 'A parameter without a registered custom dimension travels in the hit but cannot be queried in reports or the Data API, and registering it later is NOT retroactive. List what is registered: GET https://analyticsadmin.googleapis.com/v1beta/properties/<PROPERTY_ID>/customDimensions',
      note: `Measurement IDs involved: ${ids.join(', ')}. The property ID is numeric and is not visible in the browser.`,
    });
  }
  for (const h of ga4.filter((x) => x.event === 'purchase')) {
    const p = h.params || {};
    const missing = ['ep.transaction_id', 'epn.value', 'cu'].filter((k) => !p[k] && !(k === 'epn.value' && p['ep.value']));
    if (missing.length) add({ id: 'ga4-purchase-incomplete', severity: 'high', vendor: 'ga4', title: `GA4 purchase missing ${missing.join(', ')}`, evidence: [`hit #${h.n}`], fix: 'purchase needs transaction_id (de-duplication), value and currency, or revenue is lost or double counted.', verify: auditCmd });
  }
  const gtagLoaders = cap.hits.filter((h) => h.vendor === 'google-tag' && h.kind === 'loader' && /^G-/.test(h.id));
  const containerGa4 = (cap.containers || []).flatMap((c) => c.ids?.ga4 || []);
  if (!ga4.length && (gtagLoaders.length || containerGa4.length)) {
    add({
      id: 'ga4-no-hits',
      severity: 'high',
      vendor: 'ga4',
      title: 'GA4 is configured but no GA4 hit left the browser',
      evidence: [...gtagLoaders.map((h) => `gtag.js loaded for ${h.id} (#${h.n})`), ...containerGa4.map((id) => `GTM container references ${id}`)],
      fix: 'Usual causes: consent default denied with "basic" consent mode (no pings at all until accepted), a trigger that never fires, or a blocked/failed request. Re-run with --consent accept before changing anything.',
      verify: `${auditCmd} --consent accept`,
    });
  }

  // ---------------------------------------------------------------- Universal Analytics
  const ua = byVendor('ua');
  const uaConfigured = [...new Set([...(cap.containers || []).flatMap((c) => c.ids?.ua || []), ...(cap.html?.rendered?.ids?.ua || [])])];
  if (ua.length || uaConfigured.length) {
    add({ id: 'ua-legacy', severity: 'low', vendor: 'ua', title: 'Universal Analytics is still installed', evidence: [ua.length ? `hits ${ref(ua)}` : '', uaConfigured.length ? `configured IDs: ${uaConfigured.join(', ')}` : ''].filter(Boolean), fix: 'UA stopped processing data in 2023 (360 in 2024). Remove the tags: they cost page weight and confuse audits.' });
  }

  // ---------------------------------------------------------------- Google Ads
  const adsConv = cap.hits.filter((h) => h.vendor === 'google-ads' && h.label);
  for (const [key, group] of groupBy(adsConv, (h) => `${h.id}|${h.label}|${segment(h)}`)) {
    if (group.length < 2) continue;
    add({ id: 'ads-duplicate-conversion', severity: 'high', vendor: 'google-ads', title: `Google Ads conversion ${group[0].id} / ${group[0].label} sent ${group.length}x`, evidence: [`hits ${ref(group)}`], sources: sourcesFor('googleAds', group[0].id, cap), fix: 'One conversion tag per action, with a transaction_id to de-duplicate.', verify: auditCmd });
  }

  // ---------------------------------------------------------------- TikTok
  const tt = byVendor('tiktok');
  for (const [key, group] of groupBy(tt.filter((h) => h.event === 'Pageview'), (h) => `${h.id}|${h.params?.context?.page?.url || ''}|${segment(h)}`)) {
    if (group.length < 2) continue;
    add({ id: 'tiktok-duplicate-pageview', severity: 'high', vendor: 'tiktok', title: `TikTok pixel ${key.split('|')[0]}: Pageview sent ${group.length}x`, evidence: [`hits ${ref(group)}`], sources: sourcesFor('tiktok', key.split('|')[0], cap), fix: 'Load ttq.load()/ttq.page() once.', verify: auditCmd });
  }
  const ttNoEid = tt.filter((h) => TIKTOK_CONVERSION_EVENTS.has(h.event) && !h.eventId);
  if (ttNoEid.length) add({ id: 'tiktok-no-event-id', severity: 'medium', vendor: 'tiktok', title: 'TikTok conversion events without event_id', evidence: [`hits ${ref(ttNoEid)}`], fix: 'Pass event_id so the Events API can de-duplicate browser vs server events.', verify: auditCmd });

  // ---------------------------------------------------------------- Clarity / PostHog
  const clarityIds = [...new Set(cap.hits.filter((h) => h.vendor === 'clarity' && h.id).map((h) => h.id))];
  if (clarityIds.length > 1) add({ id: 'clarity-multiple-projects', severity: 'medium', vendor: 'clarity', title: `${clarityIds.length} Clarity projects load on the page`, evidence: clarityIds, fix: 'Keep one Clarity project per site; two split sessions and double the script cost.' });
  const ph = byVendor('posthog');
  const phIds = [...new Set(cap.hits.filter((h) => h.vendor === 'posthog' && h.id).map((h) => h.id))];
  if (phIds.length > 1) add({ id: 'posthog-multiple-projects', severity: 'medium', vendor: 'posthog', title: `${phIds.length} PostHog projects receive data`, evidence: phIds, fix: 'Initialise posthog once with one project key.' });
  const phPv = ph.filter((h) => h.event === '$pageview');
  for (const [key, group] of groupBy(phPv, (h) => `${h.params?.url || ''}|${segment(h)}`)) {
    const url = key.split('|')[0];
    if (group.length > 1) add({ id: 'posthog-duplicate-pageview', severity: 'high', vendor: 'posthog', title: `PostHog $pageview sent ${group.length}x for ${url || 'one page'}`, evidence: [`hits ${ref(group)}`], fix: 'Disable capture_pageview or drop the manual capture("$pageview"), not both.', verify: auditCmd });
  }

  // ---------------------------------------------------------------- GTM
  const loaded = [...new Set(cap.hits.filter((h) => h.vendor === 'gtm' && h.kind === 'loader').map((h) => h.id))];
  for (const c of cap.containers || []) {
    if (c.status === 404) add({ id: 'gtm-container-missing', severity: 'high', vendor: 'gtm', title: `${c.id} returns 404`, evidence: [`GET ${c.url} -> 404`], fix: 'The snippet references a container that does not exist or was never published. Fix the ID or publish a version.' });
    else if (c.ok && c.paused) add({ id: 'gtm-paused-tags', severity: 'info', vendor: 'gtm', title: `${c.id}: ${c.paused} paused tag(s)`, evidence: c.tags.filter((t) => t.paused).map((t) => `tag index ${t.index} (tag_id ${t.tagId})`), fix: 'Paused tags publish no configuration. Delete them if they are not coming back.' });
    if (c.ok) {
      const everyEvent = c.tags.filter((t) => !t.paused && t.once !== 'per page load' && ['meta', 'ga4', 'tiktok', 'google-ads'].includes(t.vendor) && t.firing.some((f) => f.includes('EVERY event')));
      if (everyEvent.length) add({ id: 'gtm-fires-on-every-event', severity: 'medium', vendor: 'gtm', title: `${c.id}: ${everyEvent.length} measurement tag(s) fire on every dataLayer event`, evidence: everyEvent.map((t) => `tag index ${t.index} (tag_id ${t.tagId}, ${t.type}${t.event ? ` "${t.event}"` : ''}) ${t.once}`), fix: 'A tag on an "All events" (.*) trigger fires once per dataLayer push. Unless it is set to once per page, it multiplies hits.' });
    }
  }
  const htmlGtm = cap.html?.served?.ids?.gtm || [];
  for (const id of htmlGtm) {
    if (!loaded.includes(id)) add({ id: 'gtm-snippet-not-loaded', severity: 'medium', vendor: 'gtm', title: `${id} is in the HTML but gtm.js was never requested`, evidence: [`no request to gtm.js?id=${id}`], fix: 'The snippet is commented out, blocked by consent, or loads only on interaction. Confirm it is meant to be there.' });
  }
  if (loaded.length > 1) {
    add({ id: 'gtm-multiple-containers', severity: 'info', vendor: 'gtm', title: `${loaded.length} GTM containers load on the page (${loaded.join(', ')})`, evidence: loaded.map((id) => `gtm.js?id=${id}`), fix: 'Common after agency hand-offs. Any ID configured in both containers will fire twice; the duplicate checks above say whether that is happening.' });
  }

  // ---------------------------------------------------------------- Cross-checks
  const observed = { ga4: new Set(ga4.map((h) => h.id)), meta: new Set(meta.map((h) => h.id)) };
  for (const kind of ['ga4', 'meta']) {
    const configured = new Set([...(cap.containers || []).flatMap((c) => c.ids?.[kind] || []), ...(cap.html?.rendered?.ids?.[kind] || []), ...(kind === 'ga4' ? gtagLoaders.map((h) => h.id) : [])]);
    const notConfigured = [...observed[kind]].filter((id) => id && !configured.has(id));
    if (notConfigured.length) add({ id: `${kind}-unknown-origin`, severity: 'info', vendor: kind, title: `${kind === 'ga4' ? 'GA4' : 'Meta'} IDs receiving hits that no container or page snippet declares: ${notConfigured.join(', ')}`, evidence: notConfigured.map((id) => `${id}: hits ${ref((kind === 'ga4' ? ga4 : meta).filter((h) => h.id === id))}`), fix: 'Loaded from the site\'s own JavaScript bundle or a third-party script (a platform app, a CMS plugin, a chat widget, a destination linked to a Google tag in the GA4/Ads UI). Find the owner before removing it.' });
    const silent = [...configured].filter((id) => !observed[kind].has(id) && (cap.containers || []).some((c) => c.ids?.[kind]?.includes(id)));
    if (silent.length) add({ id: `${kind}-configured-not-observed`, severity: 'info', vendor: kind, title: `Configured in GTM but no hit seen in this session: ${silent.join(', ')}`, evidence: silent.map((id) => { const src = sourcesFor(kind, id, cap); return `${id}: ${src.slice(0, 3).join(' ; ')}${src.length > 3 ? ` ; +${src.length - 3} more` : ''}`; }), fix: 'Expected if their triggers need an interaction this audit did not perform (--click), or consent. Otherwise the trigger is broken.' });
  }
  // Chrome reports sendBeacon/keepalive requests as ERR_ABORTED even when they were
  // delivered, so those are reported apart from real failures (4xx/5xx, DNS, refused).
  const aborted = (h) => /ERR_ABORTED/.test(h.failure || '');
  const failed = cap.hits.filter((h) => h.kind === 'hit' && ((h.failure && !aborted(h)) || (h.status && h.status >= 400)));
  if (failed.length) add({ id: 'hits-failed', severity: 'medium', vendor: 'network', title: `${failed.length} measurement request(s) failed`, evidence: failed.slice(0, 10).map((h) => `#${h.n} ${h.vendor} ${h.status || h.failure} ${h.url.slice(0, 120)}`), fix: 'A failed hit is a lost hit: a dead server-side tagging endpoint, a wrong custom domain, or a vendor rejecting the payload. Confirm with curl before changing tags.', verify: auditCmd });
  const abortedHits = cap.hits.filter((h) => h.kind === 'hit' && aborted(h));
  if (abortedHits.length) add({ id: 'hits-aborted', severity: 'info', vendor: 'network', title: `${abortedHits.length} measurement request(s) reported as aborted (delivery unconfirmed)`, evidence: abortedHits.slice(0, 10).map((h) => `#${h.n} ${h.vendor} "${h.event || ''}" during ${h.phase} (${h.resourceType})`), fix: 'Usually harmless: Chrome labels beacon/keepalive requests ERR_ABORTED even when they arrive. It matters when a conversion fires right before a redirect (checkout -> payment page): confirm those in the vendor\'s realtime/test-events view.' });
  const serverSide = [...new Set(cap.hits.filter((h) => h.firstParty && h.kind !== 'loader' && ['ga4', 'google-ads', 'posthog'].includes(h.vendor)).map((h) => h.host))];
  if (serverSide.length) add({ id: 'server-side-endpoint', severity: 'info', vendor: 'network', title: `Hits go to first-party endpoint(s): ${serverSide.join(', ')}`, evidence: serverSide.map((h) => `host ${h}`), fix: 'Server-side tagging or a proxy. The browser side is verified here; what the server forwards (and to which IDs) is not visible from the browser.' });
  if (cap.runtime?.cmp?.length) {
    const early = hits.filter((h) => h.phase === 'load' && ['meta', 'tiktok', 'microsoft-ads', 'linkedin', 'pinterest'].includes(h.vendor));
    if (early.length) add({ id: 'ads-before-consent', severity: 'info', vendor: 'consent', title: `Ad pixels fire before any banner interaction (CMP: ${cap.runtime.cmp.join(', ')})`, evidence: [`hits ${ref(early.slice(0, 12))}${early.length > 12 ? ' ...' : ''}`], fix: 'Whether this is a problem depends on jurisdiction and your consent model (opt-in under GDPR/ePrivacy, opt-out in most US states). Confirm it matches your policy.' });
  }

  return F.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}
