# GA4 hit anatomy and verification

## Where hits go

- `https://<region>.google-analytics.com/g/collect?v=2&tid=G-XXXXXXX...` (POST, usually `fetch` with keepalive or `sendBeacon`).
- Server-side tagging or Google's first-party mode can rewrite the path to anything on the
  site's own domain (`/metrics/ga/g/c`, `/tags/g/collect`). Recognise GA4 by protocol
  (`v=2` + `tid=G-`), never by path.
- `stats.g.doubleclick.net/g/collect` and `*/g/s/collect` are Google signals / session
  mirrors. Not separate events.
- `www.google.com/measurement/...` with `tid=G-` is a Google Ads conversion ping from a GA4
  tag, not a GA4 event.

## Batching

Shared parameters go in the URL; each event is one line of the POST body
(`en=scroll&epn.percent_scrolled=90`). GA4 holds events for up to ~5 s before sending, and
flushes on page hide. One request can carry many events.

## Parameters that matter

| Param | Meaning |
|---|---|
| `tid` | measurement ID (`G-...`) |
| `en` | event name |
| `cid` | client ID from the `_ga` cookie; should stay the same across page loads |
| `sid`, `sct`, `seg` | session id, session count, engaged session |
| `_p` | page-load id |
| `_s` | hit sequence within the page |
| `_ss`, `_fv`, `_nsi` | session start, first visit, new session id flags |
| `dl`, `dr`, `dt` | page location, referrer, title |
| `ep.<name>` / `epn.<name>` | event parameter (string / number) |
| `up.<name>` / `upn.<name>` | user property |
| `pr1`, `pr2`... | items (`id`, `nm`, `pr`, `qt`... joined with `~`) |
| `cu` | currency |
| `_dbg=1` | debug mode (shows in DebugView; dropped by a "Developer traffic" filter) |
| `gcs` | consent state `G1<ad_storage><analytics_storage>`: `G100` denied, `G111` granted, `G101` analytics only |
| `gcd` | Consent Mode v2 detail string (defaults and updates per purpose) |

## Consent Mode in one paragraph

With **advanced** consent mode the tag loads before consent and sends cookieless pings
(`gcs=G100`, no `_ga` cookie); after `gtag('consent','update',...)` hits carry `G111`.
With **basic** mode nothing loads until consent, so a visitor who ignores the banner
produces zero hits. `window.google_tag_data.ics.entries` shows `default` and `update` per
purpose: only `default` and never `update` after clicking "accept" means the CMP is not
wired to Google consent.

## Cookie check

Hits with storage granted but no `_ga` cookie: the client ID will not persist, every page
looks like a new user. Causes: `cookie_domain` mismatch, a server container expected to set
the cookie, a script deleting cookies.

## Verifying an event for real

1. Code in production with a call site.
2. Transport: `gtag('event')` is direct; `dataLayer.push({event})` needs a GTM tag (check
   with `inspect-gtm --event`).
3. Network: the hit with the right parameters (the audit).
4. Data API: `runReport` with `eventName`.
5. Custom parameters registered as custom dimensions (not retroactive).

A "key event" star and a Tag Assistant session are not evidence.

## Purchases

`purchase` needs `transaction_id` (de-duplication across reloads of the thank-you page),
`value` and `currency`. Without `transaction_id`, a refresh of the confirmation page counts
the revenue again.
