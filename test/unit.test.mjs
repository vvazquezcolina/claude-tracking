// Offline tests: decoders, the GTM parser and the duplicate rules. All IDs are fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { classify, decodeGcs, ga4CustomParams } from '../scripts/lib/vendors.mjs';
import { parseContainer, extractData, idsInHtml } from '../scripts/lib/gtm.mjs';
import { runChecks } from '../scripts/lib/checks.mjs';

const GA = 'https://www.google-analytics.com/g/collect?v=2&tid=G-TEST000001&cid=1.2&dl=https%3A%2F%2Fshop.example%2F&_p=9';

test('GA4: a batched POST body yields one hit per line, merged with URL params', () => {
  const body = 'en=scroll_depth&epn.pct=25\r\nen=scroll_depth&epn.pct=50\r\nen=add_to_cart&ep.list=home';
  const hits = classify({ url: GA, method: 'POST', postData: body });
  assert.equal(hits.length, 3);
  assert.deepEqual(hits.map((h) => h.event), ['scroll_depth', 'scroll_depth', 'add_to_cart']);
  assert.equal(hits[0].id, 'G-TEST000001');
  assert.equal(hits[1].params['epn.pct'], '50');
  assert.equal(hits[2].params.cid, '1.2');
});

test('GA4: recognised by protocol on first-party (server-side / first-party mode) paths', () => {
  const [h] = classify({ url: 'https://shop.example/metrics/ga/g/c?v=2&tid=G-TEST000001&en=page_view', method: 'POST' }, 'shop.example');
  assert.equal(h.vendor, 'ga4');
  assert.equal(h.kind, 'hit');
  assert.equal(h.firstParty, true);
});

test('GA4: the doubleclick mirror for Google signals is not counted as a hit', () => {
  const [h] = classify({ url: 'https://stats.g.doubleclick.net/g/collect?v=2&tid=G-TEST000001&en=page_view', method: 'POST' });
  assert.equal(h.kind, 'aux');
});

test('GA4: Google Ads measurement pings that carry a G- tid are not GA4 events', () => {
  assert.equal(classify({ url: 'https://www.google.com/measurement/1p-conversion/?cv=11&tid=G-TEST000001&en=session_start', method: 'GET' }).length, 0);
});

test('Meta: form-encoded POST to /tr/ is decoded (id, ev, eid, custom data)', () => {
  const body = 'id=1234567890123456&ev=Purchase&eid=order-42&cd%5Bvalue%5D=49.9&cd%5Bcurrency%5D=USD&dl=https%3A%2F%2Fshop.example%2F';
  const [h] = classify({ url: 'https://www.facebook.com/tr/', method: 'POST', postData: body, resourceType: 'document' });
  assert.equal(h.vendor, 'meta');
  assert.equal(h.id, '1234567890123456');
  assert.equal(h.event, 'Purchase');
  assert.equal(h.eventId, 'order-42');
  assert.equal(h.params['cd[value]'], '49.9');
});

test('Meta: per-pixel config request identifies an initialised pixel', () => {
  const [h] = classify({ url: 'https://connect.facebook.net/signals/config/1234567890123456?v=2.9', method: 'GET' });
  assert.deepEqual([h.vendor, h.kind, h.id], ['meta', 'config', '1234567890123456']);
});

test('TikTok: JSON body gives pixel code, event and event_id', () => {
  const body = JSON.stringify({ event: 'CompletePayment', event_id: '', context: { pixel: { code: 'CTEST00000000000000A' } } });
  const [h] = classify({ url: 'https://analytics.tiktok.com/api/v2/pixel', method: 'POST', postData: body });
  assert.deepEqual([h.id, h.event, h.eventId], ['CTEST00000000000000A', 'CompletePayment', undefined]);
});

test('PostHog: gzip-compressed batches are decoded', () => {
  const batch = [{ event: '$pageview', properties: { token: 'phc_TESTTESTTESTTESTTESTTEST', $current_url: 'https://shop.example/' } }, { event: 'signup', properties: { token: 'phc_TESTTESTTESTTESTTESTTEST' } }];
  const buf = gzipSync(Buffer.from(JSON.stringify(batch)));
  const hits = classify({ url: 'https://us.i.posthog.com/e/?compression=gzip-js&ver=1.200.0', method: 'POST', postData: buf.toString('latin1'), postDataBuffer: buf });
  assert.deepEqual(hits.map((h) => h.event), ['$pageview', 'signup']);
  assert.equal(hits[0].id, 'phc_TESTTESTTESTTESTTESTTEST');
});

test('Consent: gcs is decoded as G1<ad_storage><analytics_storage>', () => {
  assert.deepEqual(decodeGcs('G100'), { ad_storage: 'denied', analytics_storage: 'denied' });
  assert.deepEqual(decodeGcs('G101'), { ad_storage: 'denied', analytics_storage: 'granted' });
  assert.equal(decodeGcs('nope'), undefined);
});

test('GA4 custom params skip built-in dimensions', () => {
  const p = ga4CustomParams({ 'ep.page_location': 'x', 'epn.percent_scrolled': '90', 'ep.sede': 'north', 'up.plan': 'pro' });
  assert.deepEqual(p, [{ scope: 'EVENT', name: 'sede' }, { scope: 'USER', name: 'plan' }]);
});

// A minimal container in the same shape Google publishes.
const container = {
  resource: {
    version: '7',
    macros: [
      { function: '__e' },
      { function: '__c', vtp_value: '1234567890123456' },
      { function: '__c', vtp_value: 'G-TEST000001' },
    ],
    tags: [
      { function: '__cl', tag_id: 1 }, // auto-event listener, not a tag
      { function: '__html', tag_id: 50, once_per_event: true, metadata: ['map', 'name', 'Meta base'], vtp_html: ['template', "<script>fbq('init','", ['macro', 1], "');fbq('track','PageView');</script>"] },
      { function: '__gaawe', tag_id: 10, once_per_event: true, vtp_eventName: 'purchase', vtp_measurementIdOverride: ['macro', 2] },
      { function: '__paused', tag_id: 99 },
      { function: '__html', tag_id: 60, once_per_event: true, vtp_html: ['template', "<script>fbq('trackSingle','", ['macro', 1], "','AddToCart');</script>"] },
    ],
    predicates: [
      { function: '_eq', arg0: ['macro', 0], arg1: 'gtm.js' },
      { function: '_eq', arg0: ['macro', 0], arg1: 'checkout_complete' },
    ],
    // "add" lists tag INDEXES (1 and 2), not tag_id (50 and 10).
    rules: [[['if', 0], ['add', 1]], [['if', 1], ['add', 2, 4]]],
  },
  permissions: {},
};
const gtmJs = `(function(){var data = ${JSON.stringify(container)};})()`;

test('GTM: extracts the data blob without eval', () => {
  assert.equal(extractData(gtmJs).resource.version, '7');
});

test('GTM: rules map to tags by index, IDs resolve through constants', () => {
  const c = parseContainer(gtmJs, 'GTM-TEST0000');
  assert.equal(c.ok, true);
  assert.equal(c.listeners, 1);
  const meta = c.tags.find((t) => t.tagId === 50);
  assert.equal(meta.vendor, 'meta');
  assert.equal(meta.name, 'Meta base');
  assert.deepEqual(meta.ids.meta, ['1234567890123456']);
  assert.deepEqual(meta.firing, ['Page View (gtm.js)']);
  const ga4 = c.tags.find((t) => t.tagId === 10);
  assert.equal(ga4.event, 'purchase');
  assert.deepEqual(ga4.ids.ga4, ['G-TEST000001']);
  assert.deepEqual(ga4.firing, ['event equals "checkout_complete"']);
  const single = c.tags.find((t) => t.tagId === 60);
  assert.ok(single.notes.includes('fbq track: AddToCart'));
  assert.equal(c.paused, 1);
  assert.deepEqual(c.listenedEvents, ['checkout_complete']);
});

test('HTML: counts each tracking call so duplicates point at their source', () => {
  const h = idsInHtml("gtag('config','G-TEST000001'); gtag('config','G-TEST000001'); fbq('init','1234567890123456'); fbq('track','Purchase');");
  assert.equal(h.calls['gtag config G-TEST000001'], 2);
  assert.equal(h.calls['fbq track Purchase'], 1);
  assert.deepEqual(h.ids.meta, ['1234567890123456']);
});

const capture = (hits) => ({
  url: 'https://shop.example/',
  hits: hits.map((h, i) => ({ n: i + 1, t: h.t ?? i * 10, kind: 'hit', host: 'www.facebook.com', url: 'https://x', ...h })),
  console: [],
  cookies: ['_ga'],
  options: {},
  runtime: {},
  html: { served: { ids: {}, counts: {}, calls: {} }, rendered: { ids: {}, counts: {}, calls: {} } },
  containers: [],
});
const metaHit = (ev, phase, extra = {}) => ({ vendor: 'meta', id: '1234567890123456', event: ev, phase, params: { dl: 'https://shop.example/' }, ...extra });

test('Checks: two PageViews on one page load are HIGH', () => {
  const f = runChecks(capture([metaHit('PageView', 'load'), metaHit('PageView', 'scroll')]));
  assert.equal(f[0].id, 'meta-duplicate-event');
  assert.equal(f[0].severity, 'high');
});

test('Checks: one Purchase per click across two clicks is not a duplicate', () => {
  const f = runChecks(capture([metaHit('Purchase', 'click 1', { eventId: 'a', params: { dl: 'https://shop.example/', 'cd[value]': '1', 'cd[currency]': 'USD' } }), metaHit('Purchase', 'click 2', { eventId: 'b', params: { dl: 'https://shop.example/', 'cd[value]': '1', 'cd[currency]': 'USD' } })]));
  assert.equal(f.filter((x) => x.id === 'meta-duplicate-event').length, 0);
});

test('Checks: a batched GA4 series (25/50/75) is not a duplicate, a repeat is', () => {
  const ga = (pct, t) => ({ vendor: 'ga4', id: 'G-TEST000001', event: 'scroll_depth', phase: 'scroll', t, host: 'www.google-analytics.com', params: { dl: 'https://shop.example/', 'epn.pct': pct } });
  assert.equal(runChecks(capture([ga('25', 100), ga('50', 100), ga('75', 100)])).filter((x) => x.id === 'ga4-duplicate-event').length, 0);
  assert.equal(runChecks(capture([ga('25', 100), ga('25', 400)])).filter((x) => x.id === 'ga4-duplicate-event').length, 1);
});

test('Checks: ERR_ABORTED beacons are reported as unconfirmed, not failed', () => {
  const f = runChecks(capture([{ vendor: 'ga4', id: 'G-TEST000001', event: 'page_view', phase: 'load', failure: 'net::ERR_ABORTED', resourceType: 'ping', params: { dl: 'x' } }]));
  assert.ok(f.some((x) => x.id === 'hits-aborted'));
  assert.ok(!f.some((x) => x.id === 'hits-failed'));
});
