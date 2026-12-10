# Tracking audit: https://shop.example/

> Graded by the network: every finding cites the captured hits (`#n`) that prove it. Nothing here is inferred from reading source code alone.

- Captured: 2026-12-10T17:32:13.209Z with Chrome 158.0.8127.108 (headless, regular Chrome user agent)
- Phases: load (0.0s) -> scroll (6.2s) -> click 1 (12.0s) -> unload (18.6s)
- Measurement hits: 7 · other tracking requests (loaders, config, mirrors): 4
- Dry run: measurement hits were answered locally and never reached the vendors.
- Page HTML served from local file `broken-tracking.html` instead of the live site.

**Verdict:** 4 high · 1 medium · 1 low · 1 info

## Findings

### HIGH: Meta Pixel 1234567890123456: "Purchase" sent 2x from one action (click 1)

- Evidence: hits #8, #9 (same pixel, same event, same dl)
- Configured in: hard-coded in the page HTML as served by the site (fbq('init','1234567890123456') x2, fbq('track','Purchase') x2)
- Fix: Keep exactly one place that runs fbq('track','Purchase') for this pixel. Usual culprits: base code both hard-coded and in GTM, two GTM tags with the same pixel, or a tag set to fire "unlimited" on several triggers. A duplicated fbq('init') alone is harmless (fbevents de-duplicates init); a duplicated track is what inflates Events Manager.
- Verify: re-run the audit on https://shop.example/; expect exactly 1 "Purchase" hit for pixel 1234567890123456.

### HIGH: GA4 G-TEST000001: page_view sent 2x on one page load

- Evidence: hits #5, #7 (same measurement ID, same dl)
- Configured in: hard-coded in the page HTML as served by the site (gtag('config','G-TEST000001') x2)
- Fix: Load the Google tag for this ID once. If it is both hard-coded (gtag config) and in GTM, remove one; if GTM also has a GA4 Event tag named page_view, set send_page_view:false on the Google tag or drop that event tag.
- Verify: re-run the audit on https://shop.example/; expect one page_view per page load for G-TEST000001.

### HIGH: GA4 purchase missing ep.transaction_id

- Evidence: hit #11
- Fix: purchase needs transaction_id (de-duplication), value and currency, or revenue is lost or double counted.
- Verify: re-run the audit on https://shop.example/

### HIGH: GTM-TEST0000 returns 404

- Evidence: GET https://www.googletagmanager.com/gtm.js?id=GTM-TEST0000 -> 404
- Fix: The snippet references a container that does not exist or was never published. Fix the ID or publish a version.

### MEDIUM: Meta conversion events without event_id (Purchase)

- Evidence: hits #8, #9 have no eid parameter
- Fix: Pass a unique eventID (fbq("track", ev, data, {eventID})) and send the same id from your Conversions API. Without it Meta cannot de-duplicate browser vs server, so any server source (yours, a platform integration, or Meta's automatic CAPI) double counts.
- Verify: re-run the audit on https://shop.example/ with a --click that triggers the event; every conversion hit should carry eid.

### LOW: Meta "Duplicate Pixel ID" warning, but PageView is not doubled

- Evidence: console: [Meta Pixel] - Duplicate Pixel ID: 1234567890123456.
- Evidence: exactly one PageView per pixel reached the network
- Fix: fbq("init") runs more than once (often inside every event tag). Cosmetic: fbevents ignores the repeat. Clean up by keeping init only in the base tag.
- Verify: re-run the audit on https://shop.example/; the console warning should disappear.

### INFO: 1 custom GA4 parameters observed: confirm each is registered as a custom dimension

- Evidence: event param "cta_location" (on cta_click, G-TEST000001)
- Note: Measurement IDs involved: G-TEST000001. The property ID is numeric and is not visible in the browser.
- Fix: A parameter without a registered custom dimension travels in the hit but cannot be queried in reports or the Data API, and registering it later is NOT retroactive. List what is registered: GET https://analyticsadmin.googleapis.com/v1beta/properties/<PROPERTY_ID>/customDimensions

## What fired

| Vendor | ID | Events (count) | Seen as | Endpoint host |
|---|---|---|---|---|
| GA4 | `G-TEST000001` | page_view x2, cta_click x1, purchase x1 | hit | www.google-analytics.com |
| Google tag | `G-TEST000001` | - | loader | www.googletagmanager.com |
| GTM | `GTM-TEST0000` | - | loader | www.googletagmanager.com |
| Meta Pixel | `1234567890123456` | PageView x1, Purchase x2 | config, hit | connect.facebook.net, www.facebook.com |

## GTM containers

### GTM-TEST0000: not parsed (HTTP 404)

## Consent and page state

- Consent platform detected: none detected
- Google Consent Mode: not configured (the Google tag is present but no consent default or update was set)
- Cookies set: _ga, _ga_TEST000001
- fbq.getState() pixels: 1234567890123456 (fbevents de-duplicates init, so count hits, not this list)
- dataLayer pushes: `gtag js`, `gtag config G-TEST000001 x2`, `gtm.js`, `gtm.dom`, `gtm.load`, `gtag event cta_click`, `gtag event purchase`
- Served HTML contains: 2 GTM snippet(s), 2 gtag("config"), 2 fbq("init"), 2 fbq("track","PageView")
- Console warning: [Meta Pixel] - Duplicate Pixel ID: 1234567890123456.

## Hit log

| # | t | Phase | Vendor | Kind | ID | Event | event_id | Status | Endpoint |
|---|---|---|---|---|---|---|---|---|---|
| 4 | 0.5s | load | Meta Pixel | config | 1234567890123456 |  |  | 200 | connect.facebook.net/signals/config/1234567890123456 |
| 5 | 0.6s | load | GA4 | hit | G-TEST000001 | page_view |  | 204 | www.google-analytics.com/g/collect |
| 6 | 0.7s | load | Meta Pixel | hit | 1234567890123456 | PageView |  | 200 | www.facebook.com/tr/ |
| 7 | 5.6s | load | GA4 | hit | G-TEST000001 | page_view |  | 204 | www.google-analytics.com/g/collect |
| 8 | 12.1s | click 1 | Meta Pixel | hit | 1234567890123456 | Purchase |  | 200 | www.facebook.com/tr/ |
| 9 | 12.1s | click 1 | Meta Pixel | hit | 1234567890123456 | Purchase |  | 200 | www.facebook.com/tr/ |
| 10 | 17.1s | click 1 | GA4 | hit | G-TEST000001 | cta_click |  | 204 | www.google-analytics.com/g/collect |
| 11 | 17.1s | click 1 | GA4 | hit | G-TEST000001 | purchase |  | 204 | www.google-analytics.com/g/collect |

## Limitations of this run

- One headless session from one location. Geo-targeted consent, A/B tests and bot defences can change what fires.
- Server-side traffic (Conversions API, Events API, Measurement Protocol, what a server container forwards) is invisible from the browser.
- Events behind logins, carts or forms only show up if the run performs those steps (`--click`).
- Whether GA4 custom parameters are registered as dimensions, and whether Meta de-duplicates, needs the vendor admin APIs/UI; the report tells you what to check.
