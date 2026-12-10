#!/usr/bin/env node
// claude-tracking: network-graded tracking audit.
// Loads a URL in headless Chrome, records every measurement request, downloads each GTM
// container fresh, runs the checks and writes report.json + report.md.
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from './lib/vendors.mjs';
import { fetchContainer, parseContainer, idsInHtml } from './lib/gtm.mjs';
import { runChecks } from './lib/checks.mjs';
import { renderMarkdown, renderSummary } from './lib/report.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '0.1.0';

const HELP = `Usage: node scripts/audit.mjs <url> [options]

Options:
  --consent accept      Try to click the cookie banner's "accept" button after load
  --click <selector>    Click a CSS selector after load (repeatable), e.g. --click "text=Add to cart"
  --no-scroll           Skip scrolling to the bottom of the page
  --wait <ms>           Extra wait after load settles (default 5000)
  --dry-run             Answer measurement hits locally so nothing reaches the vendors
  --html <file>         Serve this local HTML file as the page at <url> (test a change before deploying)
  --out <dir>           Output directory (default ./tracking-audit/<host>-<timestamp>)
  --headed              Show the browser window
  --timeout <ms>        Navigation timeout (default 45000)
  --chrome-path <path>  Use this Chrome/Chromium binary (or set CHROME_PATH)
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    consent: { type: 'string', default: 'none' },
    click: { type: 'string', multiple: true, default: [] },
    'no-scroll': { type: 'boolean', default: false },
    wait: { type: 'string', default: '5000' },
    'dry-run': { type: 'boolean', default: false },
    html: { type: 'string' },
    out: { type: 'string' },
    headed: { type: 'boolean', default: false },
    timeout: { type: 'string', default: '45000' },
    'chrome-path': { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (opt.help || !positionals[0]) {
  process.stdout.write(HELP);
  process.exit(opt.help ? 0 : 1);
}

let target = positionals[0];
if (!/^[a-z]+:\/\//i.test(target)) target = 'https://' + target;
const pageHost = new URL(target).hostname;

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error(`playwright-core is not installed. Run:\n  npm install --prefix "${PLUGIN_ROOT}" --omit=dev --ignore-scripts\n(it does not download browsers; your installed Chrome is used)`);
  process.exit(3);
}

async function launch() {
  const attempts = [];
  const exe = opt['chrome-path'] || process.env.CHROME_PATH;
  if (exe) attempts.push({ executablePath: exe });
  attempts.push({ channel: 'chrome' }, { channel: 'msedge' }, {});
  const errors = [];
  for (const a of attempts) {
    try {
      return await chromium.launch({ headless: !opt.headed, ...a });
    } catch (err) {
      errors.push(`${JSON.stringify(a)}: ${String(err.message).split('\n')[0]}`);
    }
  }
  console.error('Could not launch a browser. Install Google Chrome, or pass --chrome-path.\n' + errors.join('\n'));
  process.exit(4);
}

const CONSENT_SELECTORS = [
  '#onetrust-accept-btn-handler',
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
  '#CybotCookiebotDialogBodyButtonAccept',
  '#didomi-notice-agree-button',
  '[data-testid="uc-accept-all-button"]',
  '.cky-btn-accept',
  '#truste-consent-button',
  '.qc-cmp2-summary-buttons button[mode="primary"]',
  'button.fc-cta-consent',
  '#axeptio_btn_acceptAll',
  '.cmplz-accept',
  '.iubenda-cs-accept-btn',
  '#wt-cli-accept-all-btn',
  '.cc-allow',
];
const CONSENT_TEXT = /^\s*(accept( all)?( cookies)?|allow( all)?( cookies)?|agree|i agree|i accept|got it|ok|aceptar( todo| todas| todas las cookies| cookies)?|acepto|permitir( todo| todas)?|tout accepter|accepter|alle akzeptieren|akzeptieren|accetta( tutto)?|aceitar( todos)?)\s*$/i;

async function acceptConsent(page) {
  for (const frame of page.frames()) {
    for (const sel of CONSENT_SELECTORS) {
      const loc = frame.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: 3000 }).catch(() => {});
        return sel;
      }
    }
  }
  for (const frame of page.frames()) {
    for (const role of ['button', 'link']) {
      const loc = frame.getByRole(role, { name: CONSENT_TEXT }).first();
      if (await loc.isVisible().catch(() => false)) {
        const label = (await loc.innerText().catch(() => role)).trim();
        await loc.click({ timeout: 3000 }).catch(() => {});
        return `${role} "${label}"`;
      }
    }
  }
  return null;
}

async function snapshotRuntime(page) {
  return page.evaluate(() => {
    const w = window;
    const cmp = [];
    const has = (cond, label) => { try { if (cond()) cmp.push(label); } catch { /* ignore */ } };
    has(() => w.OneTrust || w.Optanon, 'OneTrust');
    has(() => w.Cookiebot, 'Cookiebot');
    has(() => w.Didomi, 'Didomi');
    has(() => w.UC_UI || w.__ucCmp, 'Usercentrics');
    has(() => w._sp_ || w._sp_queue, 'Sourcepoint');
    has(() => w.Osano, 'Osano');
    has(() => w.Termly || w.termly, 'Termly');
    has(() => w._iub, 'iubenda');
    has(() => document.querySelector('.cky-consent-container'), 'CookieYes');
    has(() => document.querySelector('.cmplz-cookiebanner'), 'Complianz');
    has(() => w.klaro, 'Klaro');
    has(() => w.axeptioSDK, 'Axeptio');
    has(() => w.Shopify && w.Shopify.customerPrivacy, 'Shopify Customer Privacy');
    has(() => typeof w.__tcfapi === 'function', 'IAB TCF API');
    let googleConsent;
    try {
      const entries = w.google_tag_data && w.google_tag_data.ics && w.google_tag_data.ics.entries;
      if (entries) {
        // null = Google tag present but no consent default/update was ever set.
        googleConsent = null;
        const s = (v) => (v === undefined ? undefined : v ? 'granted' : 'denied');
        for (const [k, v] of Object.entries(entries)) {
          if (v.default === undefined && v.update === undefined) continue;
          (googleConsent ||= {})[k] = { default: s(v.default), update: s(v.update) };
        }
      }
    } catch { /* ignore */ }
    let fbqPixels;
    try { fbqPixels = w.fbq && w.fbq.getState ? w.fbq.getState().pixels.map((p) => p.id) : undefined; } catch { /* ignore */ }
    let ttqPixels;
    try { ttqPixels = w.ttq && w.ttq._i ? Object.keys(w.ttq._i) : undefined; } catch { /* ignore */ }
    const counts = new Map();
    try {
      for (const e of w.dataLayer || []) {
        if (!e || typeof e !== 'object') continue;
        let label;
        if (typeof e.event === 'string') label = e.event;
        else if (typeof e[0] === 'string') label = `gtag ${e[0]}${typeof e[1] === 'string' ? ' ' + e[1] : ''}`;
        if (label) counts.set(label, (counts.get(label) || 0) + 1);
      }
    } catch { /* ignore */ }
    const dataLayerEvents = [...counts].map(([k, n]) => (n > 1 ? `${k} x${n}` : k));
    return { cmp, googleConsent, fbqPixels, ttqPixels, dataLayerEvents };
  });
}

// ------------------------------------------------------------------------------------------
const browser = await launch();
const browserVersion = `Chrome ${browser.version()}`;
const probe = await browser.newContext();
const ua = (await (await probe.newPage()).evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome');
await probe.close();
// Meta's fbevents.js drops hits from a "HeadlessChrome" user agent, so present a normal one.
const context = await browser.newContext({ userAgent: ua, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
const page = await context.newPage();

const t0 = Date.now();
const hits = [];
const consoleMsgs = [];
const errors = [];
const phases = [];
const byRequest = new WeakMap();
let phase = 'load';
let n = 0;
const mark = (name) => { phase = name; phases.push({ name, t: Date.now() - t0 }); };

context.on('request', (req) => {
  let buf = null;
  try { buf = req.postDataBuffer(); } catch { /* ignore */ }
  const found = classify({ url: req.url(), method: req.method(), postData: req.postData(), postDataBuffer: buf, resourceType: req.resourceType() }, pageHost);
  if (!found.length) return;
  const t = Date.now() - t0;
  const rows = found.map((h) => ({ n: ++n, t, phase, ...h }));
  hits.push(...rows);
  byRequest.set(req, rows);
});
context.on('requestfinished', async (req) => {
  const rows = byRequest.get(req);
  if (!rows) return;
  const res = await req.response().catch(() => null);
  for (const r of rows) r.status = res ? res.status() : undefined;
});
context.on('requestfailed', (req) => {
  const rows = byRequest.get(req);
  if (rows) for (const r of rows) r.failure = req.failure()?.errorText || 'failed';
});
page.on('console', (msg) => {
  const text = msg.text();
  if (msg.type() === 'warning' || msg.type() === 'error' || /pixel|gtag|gtm|tiktok|posthog|clarity/i.test(text)) {
    consoleMsgs.push({ type: msg.type(), text: text.slice(0, 500), t: Date.now() - t0 });
  }
});

const localHtml = opt.html ? await readFile(opt.html, 'utf8') : null;
if (opt['dry-run'] || localHtml) {
  const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const sameDoc = (a, b) => a.replace(/#.*$/, '').replace(/\/$/, '') === b.replace(/#.*$/, '').replace(/\/$/, '');
  await context.route('**/*', async (route) => {
    const r = route.request();
    if (localHtml && r.isNavigationRequest() && r.frame() === page.mainFrame() && sameDoc(r.url(), target)) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: localHtml });
    }
    if (opt['dry-run']) {
      const found = classify({ url: r.url(), method: r.method(), postData: r.postData(), resourceType: r.resourceType() }, pageHost);
      if (found.some((h) => h.kind === 'hit' || h.kind === 'aux')) {
        if (r.resourceType() === 'image') return route.fulfill({ status: 200, contentType: 'image/gif', body: GIF });
        if (r.resourceType() === 'document') return route.fulfill({ status: 200, contentType: 'text/html', body: '' });
        return route.fulfill({ status: 204, body: '' });
      }
    }
    return route.continue();
  });
}

const timeout = Number(opt.timeout);
mark('load');
let served = '';
let finalUrl = target;
try {
  const resp = await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
  served = (await resp?.text().catch(() => '')) || '';
  finalUrl = page.url();
} catch (err) {
  errors.push(`navigation: ${String(err.message).split('\n')[0]}`);
}
await page.waitForLoadState('load', { timeout: 15000 }).catch(() => errors.push('load event did not fire within 15s'));
await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
await page.waitForTimeout(Number(opt.wait));

let consentClicked = null;
if (opt.consent === 'accept') {
  mark('consent');
  consentClicked = await acceptConsent(page);
  if (!consentClicked) errors.push('consent: no accept button found');
  await page.waitForTimeout(consentClicked ? 4000 : 500);
}
if (!opt['no-scroll']) {
  mark('scroll');
  await page.evaluate(async () => {
    const step = Math.max(400, Math.floor(window.innerHeight * 0.8));
    for (let y = 0; y < document.documentElement.scrollHeight && y < 40000; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 200));
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  }).catch((err) => errors.push(`scroll: ${String(err.message).split('\n')[0]}`));
  await page.waitForTimeout(5000);
}
for (const [i, sel] of opt.click.entries()) {
  mark(`click ${i + 1}`);
  try {
    await page.locator(sel).first().click({ timeout: 8000 });
  } catch (err) {
    errors.push(`click ${sel}: ${String(err.message).split('\n')[0]}`);
  }
  await page.waitForTimeout(3500);
}
// GA4 batches events and flushes them on a ~5s timer; give the last batch time to leave.
await page.waitForTimeout(opt.click.length ? 3000 : 1000);

const runtime = await snapshotRuntime(page).catch((err) => { errors.push(`runtime snapshot: ${String(err.message).split('\n')[0]}`); return {}; });
runtime.consentClicked = consentClicked;
const rendered = await page.content().catch(() => '');
const cookies = [...new Set((await context.cookies()).map((c) => c.name))].sort();

// Leaving the page fires pagehide/unload handlers (sendBeacon, engagement pings).
mark('unload');
await page.goto('about:blank').catch(() => {});
await page.waitForTimeout(1500);
await browser.close();

const html = { served: idsInHtml(served), rendered: idsInHtml(rendered) };
const gtmIds = [...new Set([
  ...hits.filter((h) => h.vendor === 'gtm' && h.kind === 'loader').map((h) => h.id),
  ...(html.served.ids.gtm || []),
  ...(html.rendered.ids.gtm || []),
])].slice(0, 6);
const containers = await Promise.all(gtmIds.map(async (id) => {
  const f = await fetchContainer(id);
  if (!f.text) return { id, ok: false, status: f.status, url: f.url, fetchedAt: f.fetchedAt, error: f.error };
  return { ...parseContainer(f.text, id), status: f.status, url: f.url, fetchedAt: f.fetchedAt };
}));

const cap = {
  tool: `claude-tracking ${VERSION}`,
  url: target,
  finalUrl,
  pageHost,
  startedAt: new Date(t0).toISOString(),
  browser: browserVersion,
  userAgent: ua,
  options: { consent: opt.consent, scroll: !opt['no-scroll'], clicks: opt.click, dryRun: opt['dry-run'], localHtml: opt.html ? path.basename(opt.html) : undefined, wait: Number(opt.wait) },
  phases,
  hits,
  console: consoleMsgs,
  html,
  containers,
  cookies,
  runtime,
  errors,
};
const findings = runChecks(cap);

const stamp = new Date(t0).toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const outDir = path.resolve(opt.out || path.join('tracking-audit', `${pageHost}-${stamp}`));
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'report.json'), JSON.stringify({ ...cap, findings }, null, 2));
await writeFile(path.join(outDir, 'report.md'), renderMarkdown(cap, findings));
console.log(renderSummary(cap, findings, outDir));
if (!hits.length && errors.some((e) => e.startsWith('navigation'))) process.exit(2);
