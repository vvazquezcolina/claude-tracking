# claude-tracking

**Tracking audits for Claude Code, graded by the network instead of by guesses.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757)
![Node >= 18.17](https://img.shields.io/badge/node-%3E%3D18.17-339933)

`claude-tracking` is a Claude Code plugin that audits a website's measurement setup (GA4,
Google Tag Manager, Google Ads, Meta Pixel / Conversions API, TikTok Pixel, Microsoft
Clarity, PostHog) by loading the page in headless Chrome and decoding the hits that
**actually leave the browser**. It then downloads every GTM container fresh, maps each hit
back to the tag or snippet that produced it, and gives Claude what it needs to write a
prioritized fix plan. Every finding cites the hits (`#n`) that prove it.

It is a closed loop: Claude proposes a fix, you apply it, Claude re-runs the capture, and
the item is closed only when the network shows the expected result. The grader is the
network, not another LLM and not a reading of the source code (same idea as
[headroom](https://github.com/KianSalem/headroom), with a different meter).

## Why it exists

Tracking audits usually fail in the same few ways, and none of them is fixed by reading more
code:

- **A screenshot is taken as proof.** A GA4 "key event" star can be created by typing a
  name; it says nothing about whether the event ever arrived. Tag Assistant proves one debug
  session with consent already accepted.
- **The publish "didn't work".** Browsers keep `gtm.js` for 15 minutes
  (`cache-control: private, max-age=900`), so a tab opened before the publish keeps the old
  container and the check reports the wrong thing.
- **"Duplicate Pixel ID" sends people after the wrong snippet.** The warning is about a
  repeated `init`, which Meta ignores. What inflates Events Manager is a repeated `track`,
  and `fbevents.js` itself swallows some repeats. Only counting the `/tr` hits settles it.
- **Purchases are counted twice by a source nobody remembers.** A second Conversions API
  connection with its own `event_id`s doubles every conversion, and browser hits without
  `eid` can never be de-duplicated.
- **Parameters are tracked but unusable.** A GA4 parameter without a registered custom
  dimension cannot be queried, and registering it later is not retroactive.
- **A gap is blamed on tag coverage.** "GA4 sees a third of what Clarity sees" is far more
  often a tag that started late than a page without the tag.

The plugin turns each of these into something a machine can check, and teaches Claude the
order in which to check the rest.

## Install

```text
/plugin marketplace add vvazquezcolina/claude-tracking
/plugin install tracking@claude-tracking
```

Requirements: Node.js 18.17+ and Google Chrome (Edge or a Playwright Chromium also work).
Claude Code installs the single dependency, `playwright-core`, from the lockfile. It never
downloads a browser; it drives the Chrome you already have.

## Use

Ask in plain language, or call the skills directly:

```text
> audit the tracking on https://example.com
> why do we get "Duplicate Pixel ID" on the product page?
> is add_to_cart actually reaching GA4? the button is "#add-to-cart"
> GA4 shows 60% fewer users than Clarity, the agency says the tag is missing on some pages

/tracking:audit https://example.com --consent accept
/tracking:gtm-inspect GTM-XXXXXXX --event purchase
/tracking:diagnose Meta reports twice the purchases our backend has
```

| Skill | What it does |
|---|---|
| `audit` | Runs the capture, reads the report, explains it with rules of evidence, writes a P0/P1/P2 fix plan, re-runs to verify |
| `gtm-inspect` | Reads a published container without the GTM UI: tags, names, IDs, events, triggers, consent checks, paused tags, dataLayer events |
| `diagnose` | Procedures for data discrepancies: "verified" claims, GA4 vs Clarity gaps, Meta deduplication, unqueryable parameters |

### Without Claude

The scripts are plain Node and work on their own:

```bash
npm install
node scripts/audit.mjs https://example.com --consent accept --click "text=Add to cart"
node scripts/inspect-gtm.mjs GTM-XXXXXXX --id G-XXXXXXX
```

| `audit.mjs` option | |
|---|---|
| `--consent accept` | Click the cookie banner's accept button after load (common CMPs plus text matching in several languages) |
| `--click <selector>` | Click an element after load, repeatable; each click is graded on its own |
| `--dry-run` | Capture hits, then answer them locally so nothing reaches the vendors |
| `--html <file>` | Serve a local HTML file as the page at the given URL, to test a change before deploying |
| `--no-scroll`, `--wait <ms>`, `--timeout <ms>`, `--headed`, `--chrome-path`, `--out <dir>` | |

Output: `tracking-audit/<host>-<timestamp>/report.md` (for humans and Claude) and
`report.json` (every decoded hit, container inventory, consent state, findings).

## How it works

```text
 headless Chrome ──► every request ──► vendor decoders ──► hits (#1..#n, phase, params)
   (load, consent,                      GA4 batches, Meta form posts,      │
    scroll, clicks,                     TikTok JSON, PostHog gzip...       │
    unload)                                                                ▼
 page HTML (served + rendered) ─────────────────────────────────────►  checks  ──► report.md
 gtm.js for each container, downloaded fresh ──► tags/rules/macros ──►    ▲         report.json
                                                                          │
                                   Claude: interpret, plan, fix, re-run ──┘
```

A few details that make the evidence trustworthy:

- Hits are recognised by protocol, not by host, so server-side tagging and Google's
  first-party mode (`/metrics/ga/g/c?v=2&tid=G-...`) are still decoded.
- Mirrors are not duplicates: `stats.g.doubleclick.net` signals hits, Google Ads `ccm`
  pings and Meta's automatic events are kept apart from real events.
- Duplicates are judged per page load or per click, and on parameters as well as names: a
  batched GA4 series (25/50/75 %) is not a duplicate, a repeat with identical parameters is.
- The browser presents a normal Chrome user agent, because `fbevents.js` silently drops hits
  from `HeadlessChrome`.
- Each duplicate points at its sources: how many times the page HTML calls
  `fbq('track', ...)` / `gtag('config', ...)`, and which GTM tag (index, `tag_id`, published
  name, trigger, once-per setting) can send that event.

## Example report

From [`test/fixtures/broken-tracking.html`](test/fixtures/broken-tracking.html), a synthetic
shop with six planted bugs and fake IDs, audited with
`--html ... --dry-run --click "#buy"`. Full output:
[`examples/sample-report.md`](examples/sample-report.md).

```markdown
**Verdict:** 4 high · 1 medium · 1 low · 1 info

### HIGH: Meta Pixel 1234567890123456: "Purchase" sent 2x from one action (click 1)
- Evidence: hits #8, #9 (same pixel, same event, same dl)
- Configured in: hard-coded in the page HTML as served by the site
  (fbq('init','1234567890123456') x2, fbq('track','Purchase') x2)
- Fix: Keep exactly one place that runs fbq('track','Purchase') for this pixel. [...]
- Verify: re-run the audit; expect exactly 1 "Purchase" hit for pixel 1234567890123456.

### HIGH: GA4 G-TEST000001: page_view sent 2x on one page load
- Evidence: hits #5, #7 (same measurement ID, same dl)
- Configured in: hard-coded in the page HTML (gtag('config','G-TEST000001') x2)

### HIGH: GA4 purchase missing ep.transaction_id
### HIGH: GTM-TEST0000 returns 404
### MEDIUM: Meta conversion events without event_id (Purchase)

### LOW: Meta "Duplicate Pixel ID" warning, but PageView is not doubled
- Evidence: console: [Meta Pixel] - Duplicate Pixel ID: 1234567890123456.
- Evidence: exactly one PageView per pixel reached the network

### INFO: 1 custom GA4 parameters observed: confirm each is registered as a custom dimension
- Evidence: event param "cta_location" (on cta_click, G-TEST000001)
```

Note the LOW finding: the fixture calls `fbq('track', 'PageView')` twice, yet only one
PageView left the browser. A code review would have reported a duplicate that does not
exist; the duplicated Purchase, which does exist, comes from a second click listener.

## Checks

| Finding | Severity | Proven by |
|---|---|---|
| Duplicate Meta / TikTok / PostHog page views, duplicate conversions per action | High | Same ID + event + page (or click) twice in the hit log |
| GA4 `page_view` twice per page load; same event with identical params within 1 s | High / Medium | GA4 hits grouped by measurement ID, page and parameters |
| Google Ads conversion (same AW ID + label) twice for one action | High | Conversion hits with `label` |
| GA4 `purchase` without `transaction_id` / `value` / `currency`; Meta Purchase without value/currency | High | Decoded event parameters |
| GTM container in the page returns 404 | High | Fresh `gtm.js` download |
| GA4 configured (gtag.js or GTM) but no GA4 hit left the browser | High | Loader seen, zero hits |
| Conversions without `event_id` (Meta `eid`, TikTok `event_id`) | Medium | Decoded hits |
| Consent update not reaching Google tags after accepting the banner | Medium | `gcs` per hit + `google_tag_data` consent state |
| Hits with storage granted but no `_ga` cookie | Medium | Hits + cookie jar |
| GA4 `debug_mode` in production | Medium | `_dbg` / `debug_mode` params |
| Measurement requests failing (4xx/5xx, DNS, refused), e.g. a dead server-side endpoint | Medium | Response status / network error |
| GTM measurement tags on an "every event" trigger without once-per-page | Medium | Container rules |
| Meta pixel initialised but sending nothing; GTM snippet in HTML but never loaded | Medium | Config/loader requests vs hits |
| "Duplicate Pixel ID" with no doubled PageView | Low | Console warning + hit count |
| Universal Analytics still installed | Low | UA hits or `UA-` IDs |
| Custom GA4 parameters to check against registered custom dimensions | Info | `ep.*` / `up.*` keys outside the built-in set |
| Several GA4 properties / Meta pixels / GTM containers / Clarity or PostHog projects | Info / Medium | Distinct IDs in hits and loaders |
| IDs receiving hits that no container or page snippet declares, and the reverse | Info | Hits vs container + HTML inventory |
| Ad pixels firing before any banner interaction (when a CMP is present) | Info | Phase of each hit |
| Server-side / first-party endpoints; beacons reported as aborted | Info | Host of each hit; Chrome network error |

## Limitations

- **The browser half only.** Conversions API, TikTok Events API, Measurement Protocol and
  whatever a server-side container forwards are invisible from the browser. The plugin says
  so in the report and tells Claude which vendor screen or API answers the rest.
- **One session, one location.** Geo-targeted consent banners, A/B tests and bot defences
  can change what fires. Sites behind a login or a strict bot wall may not load at all.
- **Interactions are basic.** `--click` covers buttons and links; multi-step checkouts,
  forms with validation and logged-in flows need several runs or a manual walk-through.
- **No vendor credentials.** Registered GA4 custom dimensions, Events Manager deduplication
  and report numbers need API access the plugin does not take; it prints the calls to make.
- **The GTM format is undocumented.** The parser is built from published containers and
  degrades to "unparsed" rather than guessing if Google changes it.
- **Real traffic unless `--dry-run`.** A normal run sends one session's worth of hits to
  the audited site's tools.
- **Heuristics are labelled as such.** Consent-banner clicking and template vendor detection
  are best effort; the report shows what was clicked and how vendors were inferred.

## Repository layout

```text
.claude-plugin/
  plugin.json          plugin manifest (name: tracking)
  marketplace.json     single-plugin marketplace (name: claude-tracking)
skills/
  audit/SKILL.md       run, interpret, plan, verify
  gtm-inspect/SKILL.md read a published container
  diagnose/SKILL.md    discrepancy playbooks
references/            protocol notes loaded on demand (GA4, GTM, Meta, others)
scripts/
  audit.mjs            capture + checks + report
  inspect-gtm.mjs      container inspector
  lib/                 vendors (decoders), gtm (parser), checks, report
test/
  unit.test.mjs        decoders, parser, duplicate rules (offline)
  e2e.test.mjs         full run against the broken fixture (needs Chrome)
  fixtures/broken-tracking.html
examples/sample-report.md
```

## Development

```bash
npm install
npm test            # offline unit tests
npm run test:e2e    # headless Chrome against the fixture (dry run, fake IDs)
claude --plugin-dir .   # load the plugin from this checkout
```

Contributions that add a vendor should come with a decoder test built from a real (redacted)
request and, if possible, a fixture case.

## License

MIT. See [LICENSE](LICENSE).
