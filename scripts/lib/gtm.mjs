// Downloads a published GTM web container and turns its `var data = {...}` blob into a
// readable inventory: tags -> type, vendor, IDs, event, firing triggers, paused state.
//
// Format notes (undocumented, reverse-engineered from published gtm.js files):
//   resource.tags[]        tag objects; `function` is the tag type, `vtp_*` its fields
//   resource.macros[]      variables; ["macro", N] anywhere in a value points here
//   resource.predicates[]  conditions: {function:"_eq", arg0:["macro",N], arg1:"purchase"}
//   resource.rules[]       [["if", p...], ["unless", p...], ["add", t...], ["block", t...]]
//                          The numbers in "add"/"block" are INDEXES into tags[], not tag_id.

export const GTM_ID_RE = /\bGTM-[A-Z0-9]{4,10}\b/g;

const TAG_TYPES = {
  __googtag: 'Google tag',
  __gaawc: 'GA4 Configuration (legacy)',
  __gaawe: 'GA4 Event',
  __ua: 'Universal Analytics',
  __awct: 'Google Ads Conversion',
  __sp: 'Google Ads Remarketing',
  __gclidw: 'Conversion Linker',
  __awcc: 'Google Ads Calls from Website',
  __awud: 'Google Ads User-Provided Data',
  __flc: 'Floodlight Counter',
  __fls: 'Floodlight Sales',
  __html: 'Custom HTML',
  __img: 'Custom Image',
  __baut: 'Microsoft Ads UET',
  __pntr: 'Pinterest Tag',
  __bzi: 'LinkedIn Insight',
  __hjtc: 'Hotjar',
  __twitter_website_tag: 'X (Twitter) base',
  __crto: 'Criteo OneTag',
  __cegg: 'Crazy Egg',
  __paused: 'Paused',
};

// Auto-event listeners live in tags[] but are not tags a human created.
const LISTENERS = new Set(['__cl', '__lcl', '__evl', '__sdl', '__hl', '__fsl', '__tl', '__ytl', '__jel', '__ehl']);

const BUILTIN_EVENTS = {
  'gtm.init_consent': 'Consent Initialization',
  'gtm.init': 'Initialization',
  'gtm.js': 'Page View',
  'gtm.dom': 'DOM Ready',
  'gtm.load': 'Window Loaded',
  'gtm.click': 'All Elements click',
  'gtm.linkClick': 'Link click',
  'gtm.formSubmit': 'Form submit',
  'gtm.historyChange': 'History change',
  'gtm.historyChange-v2': 'History change',
  'gtm.scrollDepth': 'Scroll depth',
  'gtm.elementVisibility': 'Element visibility',
  'gtm.timer': 'Timer',
  'gtm.video': 'YouTube video',
};

const OPS = { _eq: 'equals', _re: 'matches', _cn: 'contains', _sw: 'starts with', _ew: 'ends with', _lt: '<', _le: '<=', _gt: '>', _ge: '>=', _css: 'matches CSS' };

const ID_PATTERNS = {
  ga4: /\bG-[A-Z0-9]{6,12}\b/g,
  ua: /\bUA-\d{4,10}-\d{1,4}\b/g,
  googleAds: /\bAW-\d{6,12}\b/g,
  googleTag: /\bGT-[A-Z0-9]{6,12}\b/g,
  gtm: GTM_ID_RE,
  posthog: /\bphc_[A-Za-z0-9]{20,}\b/g,
};
const META_IN_CODE = /fbq\(\s*['"](?:init|trackSingle|trackSingleCustom)['"]\s*,\s*['"](\d{12,20})['"]|facebook\.com\/tr\?id=(\d{12,20})/g;
// fbq('track', 'Purchase') and fbq('trackSingle', '<pixel>', 'Purchase')
const META_TRACK = /fbq\(\s*['"](?:track|trackCustom)['"]\s*,\s*['"]([^'"]+)['"]|fbq\(\s*['"](?:trackSingle|trackSingleCustom)['"]\s*,\s*['"][^'"]*['"]\s*,\s*['"]([^'"]+)['"]/g;
const TIKTOK_IN_CODE = /ttq\.load\(\s*['"]([A-Z0-9]{18,22})['"]/g;
const CLARITY_IN_CODE = /clarity\.ms\/tag\/["' +]*([a-z0-9]{8,12})|["']clarity["']\s*,\s*["']script["']\s*,\s*["']([a-z0-9]{8,12})["']/g;

/** Fetch a container straight from Google with caching disabled. */
export async function fetchContainer(id) {
  // Browsers keep gtm.js for up to 15 min (cache-control: private, max-age=900), so a
  // publish can look "not live" in your own tab. Node's fetch has no HTTP cache, and the
  // no-cache headers keep any intermediary honest.
  const url = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(id)}`;
  const fetchedAt = new Date().toISOString();
  try {
    const res = await fetch(url, { headers: { 'cache-control': 'no-cache', pragma: 'no-cache' } });
    return { id, url, status: res.status, fetchedAt, text: res.ok ? await res.text() : '' };
  } catch (err) {
    return { id, url, status: 0, fetchedAt, text: '', error: String(err?.message || err) };
  }
}

/** Extract the JSON object assigned to `var data = ` without eval. */
export function extractData(js) {
  const start = js.indexOf('var data = {');
  if (start < 0) return undefined;
  let i = start + 'var data = '.length;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = i; j < js.length; j++) {
    const c = js[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(js.slice(i, j + 1)); } catch { return undefined; }
    }
  }
  return undefined;
}

/** Turn container JS into an inventory. */
export function parseContainer(js, id) {
  const data = extractData(js);
  if (!data?.resource) return { id, ok: false, error: 'Could not find the container data blob in gtm.js' };
  const r = data.resource;
  const macros = r.macros || [];
  const tags = r.tags || [];
  const predicates = r.predicates || [];
  const rules = r.rules || [];
  const perms = data.permissions || {};

  const fmt = makeFormatter(macros);

  const firing = tags.map(() => []);
  const blocking = tags.map(() => []);
  for (const rule of rules) {
    const part = (k) => (rule.find((x) => x[0] === k) || []).slice(1);
    const conds = [...part('if').map((p) => describePredicate(predicates[p], fmt)), ...part('unless').map((p) => 'NOT ' + describePredicate(predicates[p], fmt))];
    const label = conds.join(' AND ') || 'always';
    for (const t of part('add')) firing[t]?.push(label);
    for (const t of part('block')) blocking[t]?.push(label);
  }

  const listenedEvents = new Set();
  for (const p of predicates) {
    if (macros[p?.arg0?.[1]]?.function !== '__e' || !Array.isArray(p.arg0)) continue;
    if (typeof p.arg1 === 'string' && !p.arg1.startsWith('gtm.')) listenedEvents.add(p.function === '_eq' ? p.arg1 : `/${p.arg1}/`);
  }

  const out = [];
  let listeners = 0;
  tags.forEach((t, index) => {
    if (LISTENERS.has(t.function)) { listeners++; return; }
    const resolved = fmt.deep(t);
    const text = resolved.strings.join('\n');
    const vendor = tagVendor(t, text, perms[t.function]);
    const ids = findIds(text, vendor, t);
    // Meta's community template stores "standard"/"custom" in eventName and the real name
    // in standardEventName/customEventName.
    const eventName = t.vtp_eventName === 'standard' && t.vtp_standardEventName !== undefined ? fmt.value(t.vtp_standardEventName)
      : t.vtp_eventName === 'custom' && t.vtp_customEventName !== undefined ? fmt.value(t.vtp_customEventName)
      : t.vtp_eventName !== undefined ? fmt.value(t.vtp_eventName)
      : t.vtp_standardEventName !== undefined ? fmt.value(t.vtp_standardEventName)
      : t.vtp_conversionLabel !== undefined ? 'conversion ' + fmt.value(t.vtp_conversionLabel)
      : undefined;
    const notes = [];
    if (t.function === '__html') {
      const tracks = [...text.matchAll(META_TRACK)].map((x) => x[1] || x[2]);
      const inits = [...text.matchAll(/fbq\(\s*['"]init['"]/g)].length;
      if (inits && tracks.some((e) => e !== 'PageView')) notes.push('re-initialises the Meta pixel inside an event tag (source of "Duplicate Pixel ID" warnings)');
      if (tracks.length) notes.push('fbq track: ' + [...new Set(tracks)].join(', '));
      const gtagCfg = [...text.matchAll(/gtag\(\s*['"]config['"]\s*,\s*['"]([^'"]+)['"]/g)].map((x) => x[1]);
      if (gtagCfg.length) notes.push('gtag config: ' + gtagCfg.join(', '));
    }
    const consent = Array.isArray(t.consent) ? t.consent.slice(1).filter((x) => typeof x === 'string') : [];
    if (consent.length) notes.push(`requires consent: ${consent.join(', ')}`);
    const seq = (k) => (Array.isArray(t[k]) ? t[k].slice(1).filter((x) => Array.isArray(x) && x[0] === 'tag').map((x) => x[1]) : []);
    if (seq('setup_tags').length) notes.push(`setup tag(s): index ${seq('setup_tags').join(', ')}`);
    if (seq('teardown_tags').length) notes.push(`cleanup tag(s): index ${seq('teardown_tags').join(', ')}`);
    if (t.function === '__googtag' || t.function === '__gaawc') {
      if (/send_page_view[^\n]*false/.test(text) || t.vtp_sendPageView === false) notes.push('send_page_view: false');
    }
    // Tag names are only published when "Include tag name" is enabled in the tag settings.
    const meta = Array.isArray(t.metadata) ? t.metadata : [];
    const nameAt = meta.indexOf('name');
    out.push({
      index,
      tagId: t.tag_id,
      name: nameAt > 0 && typeof meta[nameAt + 1] === 'string' ? meta[nameAt + 1] : undefined,
      fn: t.function,
      type: TAG_TYPES[t.function] || (t.function.startsWith('__cvt') ? 'Community template' : t.function),
      vendor,
      paused: t.function === '__paused',
      ids,
      event: eventName || undefined,
      firing: t.function === '__paused' ? [] : firing[index],
      blocking: blocking[index],
      once: t.once_per_load ? 'per page load' : t.once_per_event ? 'per event' : 'unlimited',
      notes,
    });
  });

  const idsByVendor = {};
  for (const t of out) {
    if (t.paused) continue;
    for (const [kind, list] of Object.entries(t.ids)) {
      idsByVendor[kind] = [...new Set([...(idsByVendor[kind] || []), ...list])];
    }
  }

  return {
    id,
    ok: true,
    version: r.version || data.blob?.['1'],
    tags: out,
    listeners,
    listenedEvents: [...listenedEvents].sort(),
    paused: out.filter((t) => t.paused).length,
    ids: idsByVendor,
  };
}

function describePredicate(p, fmt) {
  if (!p) return '?';
  const left = fmt.value(p.arg0);
  const op = (p.negate ? 'NOT ' : '') + (OPS[p.function] || p.function);
  const right = p.arg1;
  if (left === '{{Event}}' && p.function === '_eq' && BUILTIN_EVENTS[right]) return `${BUILTIN_EVENTS[right]} (${right})`;
  if (left === '{{Event}}' && p.function === '_re' && (right === '.*' || right === '.+')) return 'EVERY event (regex .*)';
  if (left === '{{Event}}') return `event ${op} "${right}"`;
  return `${left} ${op} "${right}"`;
}

function makeFormatter(macros) {
  const label = (i, seen) => {
    const m = macros[i];
    if (!m) return `{{macro ${i}}}`;
    switch (m.function) {
      case '__c': return seen.has(i) ? '{{const}}' : value(m.vtp_value, new Set([...seen, i]));
      case '__e': return '{{Event}}';
      case '__v': return `{{dlv ${m.vtp_name}}}`;
      case '__u': return `{{Page ${m.vtp_component || 'URL'}}}`;
      case '__k': return `{{cookie ${m.vtp_name}}}`;
      case '__j': return `{{js ${m.vtp_name}}}`;
      case '__jsm': return '{{Custom JS}}';
      case '__f': return '{{Referrer}}';
      case '__r': return '{{Random}}';
      case '__cid': return '{{Container ID}}';
      case '__ctv': return '{{Container Version}}';
      case '__dbg': return '{{Debug Mode}}';
      case '__gas': return '{{GA settings}}';
      case '__gtcs': return '{{Google tag settings}}';
      case '__awec': return '{{User-provided data}}';
      case '__aev': return `{{auto-event ${m.vtp_varType || ''}}}`.replace(' }}', '}}');
      case '__remm':
      case '__smm': return '{{Lookup table}}';
      default: return `{{${m.function.replace(/^__/, '')}}}`;
    }
  };
  const value = (v, seen = new Set()) => {
    if (v === null || v === undefined) return '';
    if (typeof v !== 'object') return String(v);
    if (!Array.isArray(v)) return JSON.stringify(v);
    switch (v[0]) {
      case 'macro': return label(v[1], seen);
      case 'escape': return value(v[1], seen);
      case 'template': return v.slice(1).map((x) => value(x, seen)).join('');
      case 'list': return v.slice(1).map((x) => value(x, seen)).join(', ');
      case 'map': {
        const parts = [];
        for (let i = 1; i < v.length; i += 2) parts.push(`${value(v[i], seen)}=${value(v[i + 1], seen)}`);
        return parts.join('; ');
      }
      case 'tag': return `tag#${v[1]}`;
      default: return v.map((x) => value(x, seen)).join(' ');
    }
  };
  // Collect every string reachable from a tag, following constants and lookup tables so
  // that IDs stored in variables are found too.
  const deep = (root) => {
    const strings = [];
    const seen = new Set();
    const walk = (v, depth) => {
      if (depth > 12 || v === null || v === undefined) return;
      if (typeof v === 'string') { strings.push(v); return; }
      if (typeof v !== 'object') return;
      if (Array.isArray(v) && v[0] === 'macro' && typeof v[1] === 'number') {
        if (seen.has(v[1])) return;
        seen.add(v[1]);
        const m = macros[v[1]];
        if (m && ['__c', '__remm', '__smm'].includes(m.function)) walk(m, depth + 1);
        return;
      }
      if (Array.isArray(v) && v[0] === 'template') { strings.push(value(v)); return; }
      for (const [k, x] of Object.entries(v)) if (k !== 'function' && k !== 'metadata') walk(x, depth + 1);
    };
    walk(root, 0);
    return { strings };
  };
  return { value, deep };
}

function tagVendor(t, text, perm) {
  const fn = t.function;
  if (['__googtag', '__gaawc', '__gaawe'].includes(fn)) return 'ga4';
  if (fn === '__ua') return 'ua';
  if (['__awct', '__sp', '__gclidw', '__awcc', '__awud'].includes(fn)) return 'google-ads';
  if (['__flc', '__fls'].includes(fn)) return 'floodlight';
  if (fn === '__baut') return 'microsoft-ads';
  if (fn === '__pntr') return 'pinterest';
  if (fn === '__bzi') return 'linkedin';
  if (fn === '__hjtc') return 'hotjar';
  if (fn === '__paused') return 'unknown';
  const hay = text + ' ' + JSON.stringify(perm || {});
  if (/fbq|connect\.facebook\.net|fbevents/.test(hay)) return 'meta';
  if (/ttq|analytics\.tiktok\.com/.test(hay)) return 'tiktok';
  if (/clarity\.ms|["']clarity["']/.test(hay)) return 'clarity';
  if (/posthog/i.test(hay)) return 'posthog';
  if (/uetq|bat\.bing\.com/.test(hay)) return 'microsoft-ads';
  if (/gtag\(|googletagmanager\.com\/gtag/.test(hay)) return 'google-tag';
  if (/access_consent/.test(hay) && /"write":true/.test(JSON.stringify(perm?.access_consent || {}))) return 'consent';
  if (/hotjar/.test(hay)) return 'hotjar';
  if (/linkedin|_linkedin_partner_id/.test(hay)) return 'linkedin';
  if (/pintrk/.test(hay)) return 'pinterest';
  return 'other';
}

function findIds(text, vendor, tag) {
  const ids = {};
  const add = (k, v) => { if (v) (ids[k] ||= new Set()).add(v); };
  for (const [kind, re] of Object.entries(ID_PATTERNS)) for (const m of text.matchAll(re)) add(kind, m[0]);
  for (const m of text.matchAll(META_IN_CODE)) add('meta', m[1] || m[2]);
  for (const m of text.matchAll(TIKTOK_IN_CODE)) add('tiktok', m[1]);
  for (const m of text.matchAll(CLARITY_IN_CODE)) add('clarity', m[1] || m[2]);
  if (['__awct', '__sp'].includes(tag.function) && /^\d+$/.test(String(tag.vtp_conversionId))) add('googleAds', 'AW-' + tag.vtp_conversionId);
  if (vendor === 'meta' && tag.function.startsWith('__cvt')) {
    // Template fields such as vtp_pixelId / vtp_pixelIds hold bare digit strings.
    for (const m of text.matchAll(/\b\d{15,16}\b/g)) add('meta', m[0]);
  }
  if (vendor === 'tiktok' && tag.function.startsWith('__cvt')) {
    for (const m of text.matchAll(/\b[A-Z0-9]{20}\b/g)) add('tiktok', m[0]);
  }
  return Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, [...v]]));
}

/** IDs hard-coded in page HTML (as served, or as rendered after scripts ran). */
export function idsInHtml(html) {
  const ids = {};
  const add = (k, v) => { if (v) (ids[k] ||= new Set()).add(v); };
  for (const [kind, re] of Object.entries(ID_PATTERNS)) for (const m of html.matchAll(re)) add(kind, m[0]);
  for (const m of html.matchAll(META_IN_CODE)) add('meta', m[1] || m[2]);
  for (const m of html.matchAll(TIKTOK_IN_CODE)) add('tiktok', m[1]);
  for (const m of html.matchAll(CLARITY_IN_CODE)) add('clarity', m[1] || m[2]);
  // How many times the page code makes each call: "fbq track Purchase" -> 2.
  const calls = {};
  const CALL_RE = /fbq\(\s*['"](init|track|trackCustom)['"]\s*,\s*['"]([^'"]+)['"]|gtag\(\s*['"](config|event)['"]\s*,\s*['"]([^'"]+)['"]/g;
  for (const m of html.matchAll(CALL_RE)) {
    const k = m[1] ? `fbq ${m[1]} ${m[2]}` : `gtag ${m[3]} ${m[4]}`;
    calls[k] = (calls[k] || 0) + 1;
  }
  const counts = {
    fbqInit: (html.match(/fbq\(\s*['"]init['"]/g) || []).length,
    fbqTrackPageView: (html.match(/fbq\(\s*['"]track['"]\s*,\s*['"]PageView['"]/g) || []).length,
    gtagConfig: (html.match(/gtag\(\s*['"]config['"]/g) || []).length,
    gtmSnippet: (html.match(/googletagmanager\.com\/gtm\.js|['"]gtm\.js['"]/g) || []).length,
  };
  return { ids: Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, [...v]])), counts, calls };
}
