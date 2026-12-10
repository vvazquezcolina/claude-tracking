// Recognises measurement requests and decodes their payloads into normalised "hits".
// Every hit keeps the raw URL so a finding can always point back to the evidence.
import { gunzipSync } from 'node:zlib';

const GOOGLE_HOSTS = /(^|\.)(google-analytics\.com|analytics\.google\.com|googletagmanager\.com|google\.com|doubleclick\.net|googleadservices\.com|googlesyndication\.com)$/;

// Meta sends these on its own (button-click heuristics, page metadata). They are not
// configured events, so they never count as duplicates.
export const META_AUTOMATIC_EVENTS = new Set(['Microdata', 'SubscribedButtonClick', 'PageMetadata']);
export const META_CONVERSION_EVENTS = new Set([
  'Purchase', 'Lead', 'CompleteRegistration', 'InitiateCheckout', 'AddToCart', 'AddPaymentInfo',
  'Subscribe', 'StartTrial', 'Contact', 'Schedule', 'SubmitApplication', 'Donate',
]);
export const TIKTOK_CONVERSION_EVENTS = new Set([
  'CompletePayment', 'PlaceAnOrder', 'SubmitForm', 'Contact', 'CompleteRegistration', 'AddToCart',
  'InitiateCheckout', 'AddPaymentInfo', 'Subscribe', 'Purchase', 'Lead',
]);

/** Trackers we only inventory (host/path pattern + optional ID param). */
const OTHER_TRACKERS = [
  { vendor: 'microsoft-ads', re: /^bat\.bing\.(com|net)$/, path: /^\/action/, idParam: 'ti', eventParam: 'evt' },
  { vendor: 'linkedin', re: /^px\.ads\.linkedin\.com$/, idParam: 'pid' },
  { vendor: 'pinterest', re: /^ct\.pinterest\.com$/, idParam: 'tid', eventParam: 'event' },
  { vendor: 'snapchat', re: /^tr(-shadow)?\.snapchat\.com$/ },
  { vendor: 'x-twitter', re: /^(analytics\.twitter\.com|t\.co|static\.ads-twitter\.com)$/, path: /adsct|i\/adsct|uwt/ },
  { vendor: 'reddit', re: /^alb\.reddit\.com$/, idParam: 'id', eventParam: 'event' },
  { vendor: 'hotjar', re: /(^|\.)hotjar\.(com|io)$/ },
  { vendor: 'segment', re: /^(api\.segment\.io|cdn\.segment\.com)$/ },
  { vendor: 'amplitude', re: /^(api2?\.amplitude\.com|api\.eu\.amplitude\.com)$/ },
  { vendor: 'mixpanel', re: /^api(-js)?\.mixpanel\.com$/ },
  { vendor: 'adobe', re: /(\.omtrdc\.net|\.2o7\.net|^assets\.adobedtm\.com)$/ },
  { vendor: 'plausible', re: /^plausible\.io$/, path: /^\/api\/event/ },
  { vendor: 'floodlight', re: /^(ad|fls)\.doubleclick\.net$/, path: /^\/activity/ },
];

function qs(search) {
  const out = {};
  for (const [k, v] of new URLSearchParams(search)) out[k] = v;
  return out;
}

function tryJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

const isFirstParty = (host, pageHost) =>
  !!pageHost && (host === pageHost || host.endsWith('.' + registrable(pageHost)));

function registrable(host) {
  // Good enough for first-party detection; not a public-suffix-list implementation.
  const parts = host.split('.');
  return parts.length > 2 ? parts.slice(-2).join('.') : host;
}

/**
 * Classify one request. Returns an array of hits (a batched GA4/PostHog request yields
 * several) or an empty array when the request is not measurement-related.
 *
 * @param {{url:string, method:string, postData?:string|null, postDataBuffer?:Buffer|null, resourceType?:string}} req
 * @param {string} pageHost hostname of the audited page, used to flag first-party (server-side) endpoints
 */
export function classify(req, pageHost = '') {
  let u;
  try { u = new URL(req.url); } catch { return []; }
  if (!/^https?:$/.test(u.protocol)) return [];
  const host = u.hostname;
  const path = u.pathname;
  const q = qs(u.search);
  const body = req.postData ?? '';
  const base = { url: req.url, host, method: req.method, resourceType: req.resourceType };
  const fp = isFirstParty(host, pageHost);

  // --- Google Tag Manager / Google tag loaders -------------------------------------------
  if (/\/gtm\.js$/.test(path) && /^GTM-/.test(q.id || '')) {
    return [{ ...base, vendor: 'gtm', kind: 'loader', id: q.id, firstParty: !GOOGLE_HOSTS.test(host) }];
  }
  if (/\/gtag\/js$/.test(path) && q.id) {
    return [{ ...base, vendor: 'google-tag', kind: 'loader', id: q.id, firstParty: !GOOGLE_HOSTS.test(host) }];
  }

  // --- GA4 ---------------------------------------------------------------------------------
  // Recognised by protocol (v=2 + tid=G-...), not by path: server-side tagging and Google's
  // first-party mode rewrite /g/collect to arbitrary paths such as /metrics/ga/g/c.
  if (q.v === '2' && /^G-/.test(q.tid || '') && !/\/measurement\//.test(path)) {
    // stats.g.doubleclick.net mirrors GA4 hits for Google signals; it is not a second event.
    const aux = /(^|\.)doubleclick\.net$/.test(host) || /\/s\/collect$/.test(path);
    const lines = body.split(/\r?\n/).filter((l) => l.includes('en='));
    const events = lines.length ? lines.map((l) => ({ ...q, ...qs(l) })) : [q];
    return events.map((p) => ({
      ...base,
      vendor: 'ga4',
      kind: aux ? 'aux' : 'hit',
      id: p.tid,
      event: p.en,
      firstParty: !GOOGLE_HOSTS.test(host),
      params: p,
    }));
  }
  if (/\/s\/collect$/.test(path) && GOOGLE_HOSTS.test(host)) {
    return [{ ...base, vendor: 'ga4', kind: 'aux', id: q.tid, event: undefined, params: q }];
  }

  // --- Universal Analytics (sunset) -----------------------------------------------------------
  if (/\/(r\/|j\/)?collect$/.test(path) && /^UA-/.test(q.tid || '')) {
    const p = { ...q, ...(body ? qs(body) : {}) };
    return [{ ...base, vendor: 'ua', kind: 'hit', id: p.tid, event: p.t, params: p }];
  }

  // --- Google Ads ----------------------------------------------------------------------------
  let m;
  if (GOOGLE_HOSTS.test(host) && (m = path.match(/\/pagead\/(viewthroughconversion|conversion)\/(\d+)\/?/))) {
    return [{ ...base, vendor: 'google-ads', kind: q.label ? 'hit' : 'aux', id: 'AW-' + m[2], event: q.label ? 'conversion' : q.en, label: q.label, params: q }];
  }
  if (/\/ccm\/collect$/.test(path) && /^AW-/.test(q.tid || '')) {
    return [{ ...base, vendor: 'google-ads', kind: 'aux', id: q.tid, event: q.en, label: q.label, firstParty: !GOOGLE_HOSTS.test(host), params: q }];
  }
  if (GOOGLE_HOSTS.test(host) && (m = path.match(/\/(rmkt\/collect|pagead\/1p-user-list|pagead\/1p-conversion)\/(\d+)/))) {
    return [{ ...base, vendor: 'google-ads', kind: 'aux', id: 'AW-' + m[2], event: q.en, params: q }];
  }

  // --- Meta Pixel ----------------------------------------------------------------------------
  if (/(^|\.)facebook\.com$/.test(host) && /^\/tr\/?$/.test(path)) {
    const p = { ...q, ...(body && !body.startsWith('{') ? qs(body) : {}) };
    return [{ ...base, vendor: 'meta', kind: 'hit', id: p.id, event: p.ev, eventId: p.eid || undefined, params: p }];
  }
  if (host === 'connect.facebook.net') {
    if ((m = path.match(/^\/signals\/config\/(\d+)/))) return [{ ...base, vendor: 'meta', kind: 'config', id: m[1] }];
    if (/fbevents\.js$/.test(path)) return [{ ...base, vendor: 'meta', kind: 'loader' }];
    return [];
  }

  // --- TikTok --------------------------------------------------------------------------------
  if (/(^|\.)tiktok\.com$|(^|\.)tiktokw\.us$/.test(host)) {
    if (/events\.js$/.test(path) && q.sdkid) return [{ ...base, vendor: 'tiktok', kind: 'loader', id: q.sdkid }];
    if (/^\/api\/v2\/pixel\/?$/.test(path)) {
      const j = tryJson(body) || {};
      const code = j?.context?.pixel?.code || (j.message_id || '').split('-').pop()?.split('#')[0] || undefined;
      return [{ ...base, vendor: 'tiktok', kind: 'hit', id: code, event: j.event, eventId: j.event_id || undefined, params: j }];
    }
    if (/\/api\/v2\/|enrich_ipv6/.test(path)) return [{ ...base, vendor: 'tiktok', kind: 'aux' }];
    return [];
  }

  // --- Microsoft Clarity ---------------------------------------------------------------------
  if (/(^|\.)clarity\.ms$/.test(host)) {
    if ((m = path.match(/^\/tag\/(?:[a-z]+\/)?([a-z0-9]{6,12})$/i))) return [{ ...base, vendor: 'clarity', kind: 'loader', id: m[1] }];
    if (/\/collect$/.test(path)) return [{ ...base, vendor: 'clarity', kind: 'hit', event: 'collect' }];
    return [];
  }

  // --- PostHog (cloud or reverse-proxied) ----------------------------------------------------
  const phCloud = /(^|\.)posthog\.com$/.test(host);
  const phPath = /^(\/[\w-]+)*\/(e|i\/v0\/e|batch|capture|track|engage|s|decide|flags)\/?$/.test(path);
  if ((phCloud && phPath) || (phPath && q.ver && ('compression' in q || '_' in q || 'ip' in q))) {
    if (/\/(decide|flags)\/?$/.test(path)) {
      const cfg = decodePosthogBody(req, q);
      const token = (Array.isArray(cfg) ? cfg[0] : cfg)?.token || q.token;
      return [{ ...base, vendor: 'posthog', kind: 'config', id: token, firstParty: !phCloud }];
    }
    if (/\/s\/?$/.test(path)) return [{ ...base, vendor: 'posthog', kind: 'aux', event: '$snapshot', firstParty: !phCloud }];
    const decoded = decodePosthogBody(req, q);
    const list = Array.isArray(decoded) ? decoded : decoded?.batch || (decoded ? [decoded] : [{}]);
    return list.map((e) => ({
      ...base,
      vendor: 'posthog',
      kind: 'hit',
      id: e.api_key || e.token || e?.properties?.token || decoded?.api_key,
      event: e.event,
      firstParty: !phCloud,
      params: { event: e.event, distinct_id: e?.properties?.distinct_id, url: e?.properties?.$current_url },
    }));
  }
  if (phCloud && /array\.js$|array\/phc_/.test(path)) return [{ ...base, vendor: 'posthog', kind: 'loader' }];

  // --- Everything else we recognise only by host ---------------------------------------------
  for (const t of OTHER_TRACKERS) {
    if (!t.re.test(host)) continue;
    if (t.path && !t.path.test(path)) continue;
    const p = { ...q, ...(body && !body.startsWith('{') ? qs(body) : {}) };
    return [{ ...base, vendor: t.vendor, kind: 'hit', id: t.idParam ? p[t.idParam] : undefined, event: t.eventParam ? p[t.eventParam] : undefined, firstParty: fp }];
  }
  return [];
}

function decodePosthogBody(req, q) {
  const buf = req.postDataBuffer;
  const text = req.postData ?? '';
  try {
    if (q.compression === 'gzip-js' && buf) return JSON.parse(gunzipSync(buf).toString('utf8'));
    if (q.compression === 'base64' || text.startsWith('data=')) {
      const data = new URLSearchParams(text).get('data') || '';
      return JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    }
  } catch { /* fall through */ }
  return tryJson(text);
}

/** GA4 `gcs` = G1<ad_storage><analytics_storage>, 1 = granted, 0 = denied. */
export function decodeGcs(gcs) {
  if (!gcs || !/^G1[01]{2}$/.test(gcs)) return undefined;
  return { ad_storage: gcs[2] === '1' ? 'granted' : 'denied', analytics_storage: gcs[3] === '1' ? 'granted' : 'denied' };
}

/** GA4 event params that are NOT custom: built-in dimensions and protocol fields. */
export const GA4_BUILTIN_PARAMS = new Set([
  'page_location', 'page_referrer', 'page_title', 'engagement_time_msec', 'session_engaged', 'debug_mode',
  'percent_scrolled', 'link_url', 'link_domain', 'link_classes', 'link_id', 'link_text', 'outbound',
  'file_extension', 'file_name', 'video_current_time', 'video_duration', 'video_percent', 'video_provider',
  'video_title', 'video_url', 'visible', 'search_term', 'form_id', 'form_name', 'form_destination',
  'form_length', 'form_submit_text', 'transaction_id', 'value', 'currency', 'coupon', 'shipping', 'tax',
  'affiliation', 'payment_type', 'shipping_tier', 'item_list_id', 'item_list_name', 'promotion_id',
  'promotion_name', 'creative_name', 'creative_slot', 'method', 'content_type', 'item_id', 'content_group',
  'campaign', 'source', 'medium', 'term', 'content', 'gclid', 'dclid', 'srsltid', 'ignore_referrer',
  'firebase_screen', 'firebase_screen_class', 'ads_data_redaction', 'event_callback', 'event_timeout',
  'send_to', 'non_interaction', 'user_data', 'event_id', 'page_path', 'language', 'screen_resolution',
]);

/** Pull `ep.*` / `epn.*` / `up.*` keys out of a decoded GA4 hit. */
export function ga4CustomParams(params) {
  const out = [];
  for (const k of Object.keys(params || {})) {
    const m = k.match(/^(ep|epn|up|upn)\.(.+)$/);
    if (!m) continue;
    const name = m[2];
    if (GA4_BUILTIN_PARAMS.has(name)) continue;
    out.push({ scope: m[1].startsWith('u') ? 'USER' : 'EVENT', name });
  }
  return out;
}
