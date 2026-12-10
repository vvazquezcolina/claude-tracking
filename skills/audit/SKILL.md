---
name: audit
description: Audit a website's analytics and ad tracking (GA4, Google Tag Manager, Google Ads, Meta Pixel / Conversions API, TikTok Pixel, Microsoft Clarity, PostHog) from real network evidence. Loads the URL in headless Chrome, captures and decodes every measurement hit, downloads each GTM container fresh, flags duplicates, consent problems, missing event_id / transaction_id and dead tags, and returns a prioritized fix plan. Use when the user asks to audit, check, debug or verify tracking, tags, pixels, GA4, GTM, Meta pixel, conversions or analytics on a URL; reports a "Duplicate Pixel ID" warning or double-counted page views or purchases; or wants to confirm that a GTM publish or tracking change is live.
argument-hint: <url> [--consent accept] [--click "<selector>"] [--dry-run] [--html <file>]
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/audit.mjs" *)
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/inspect-gtm.mjs" *)
---

# Network-graded tracking audit

A statement about tracking is true only if a hit that left the browser proves it. Do not
conclude from source code, a GTM screenshot, a GA4 "key event" star or a Tag Assistant
session. Run the capture, read the hits, then explain.

## 1. Choose the run

Target: `$ARGUMENTS` (if empty, ask for the URL).

| The user wants to know | Run with |
|---|---|
| "Audit / check the tracking on X" | no flags first; if the report shows a consent platform, run again with `--consent accept` and compare |
| Whether a specific event fires (add_to_cart, purchase, lead) | `--click "<selector>"` for the element that triggers it (repeatable, one click per flag). Ask for or find the selector; `text=Add to cart` works |
| Consent behaviour | two runs: without and with `--consent accept` |
| A change before deploying it | `--html <local file>` with the production URL, so cookies and hostnames match |
| No test traffic in their property | `--dry-run` (hits are captured, then answered locally) |

## 2. Run

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/audit.mjs" <url> [flags]
```

- It takes 20-40 s and prints a short summary plus the report path (default
  `./tracking-audit/<host>-<timestamp>/`, worth adding to `.gitignore`).
- Exit 3: dependencies missing. Run `npm install --prefix "${CLAUDE_PLUGIN_ROOT}" --omit=dev --ignore-scripts`
  (installs `playwright-core` only; no browser download) and retry.
- Exit 4: no Chrome found. Ask the user to install Chrome or pass `--chrome-path`.
- Exit 2: the page did not load. Report the navigation error; do not guess.

## 3. Read the report

Read `report.md` (findings first, then inventory, GTM tables, consent, hit log). Open
`report.json` only to quote a raw parameter. Every finding cites hits as `#n`; keep those
references in what you tell the user.

## 4. Interpret: rules of evidence

- **Count hits, not calls.** Code that calls `fbq('track','PageView')` twice may still send
  one PageView (fbevents drops some repeats); code that looks fine may send two. The hit log
  decides.
- `fbq.getState()` lists a pixel once even when `init` ran twice. A duplicated `init` only
  produces the "Duplicate Pixel ID" console warning; a duplicated `track` inflates data.
- GA4 batches events: one request can hold several lines, each a separate event. A series
  (25/50/75 %) is not a duplicate; identical parameters inside one second are.
- `stats.g.doubleclick.net/g/collect` mirrors GA4 for Google signals. It is not a second hit.
- `gcs=G100` = ad and analytics storage denied (cookieless pings), `G111` = both granted.
  The report also shows `google_tag_data` consent state (default vs update).
- First-party endpoints (`/metrics/...`, a custom subdomain) mean server-side tagging or
  Google's first-party mode. The browser half is verified; what the server forwards is not.
- `ERR_ABORTED` on a beacon usually still arrived. It matters for a conversion fired right
  before a redirect.
- What the browser cannot prove (Conversions API, registered custom dimensions, Events
  Manager deduplication, numbers in reports): say so, and give the check from the references.

Protocol details, when you need them:
[GA4](${CLAUDE_PLUGIN_ROOT}/references/ga4.md) ·
[GTM](${CLAUDE_PLUGIN_ROOT}/references/gtm.md) ·
[Meta](${CLAUDE_PLUGIN_ROOT}/references/meta.md) ·
[TikTok, Clarity, PostHog, Google Ads](${CLAUDE_PLUGIN_ROOT}/references/other-vendors.md)

To dig into one container or event without re-running the browser:
`node "${CLAUDE_PLUGIN_ROOT}/scripts/inspect-gtm.mjs" GTM-XXXX --event purchase` (or `--id <pixel>`).

## 5. Deliver a prioritized fix plan

Start with one verdict line (what is measured correctly, what is not). Then:

- **P0, data is wrong now:** HIGH findings (duplicate page views or conversions, purchase
  without value/currency/transaction_id, a 404 container).
- **P1, data is lost or unusable:** GA4 configured but silent, consent update not reaching
  Google tags, no `_ga` cookie, failed hits, conversions without event_id while a server
  source exists, custom parameters that may lack a registered dimension.
- **P2, hygiene:** paused tags, Universal Analytics leftovers, duplicate `init` warnings,
  extra containers or pixels nobody owns.

For each item give: the evidence (`#n`), the exact source (page HTML, or container + tag
index + `tag_id` + tag name; in GTM rules the numbers are indexes into `tags[]`, so always
quote the `tag_id` the user can search for), the change, and the verification ("re-run with
the same flags; expect exactly one PageView for pixel X"). Do not paste the whole report.

## 6. Close the loop

After a change, run the same command again. An item is done only when the network shows the
expected result. After a GTM publish this tool already downloads `gtm.js` fresh, but the
user's own browser can keep the old container for up to 15 minutes
(`cache-control: private, max-age=900`): tell them, or have them run
`await fetch('https://www.googletagmanager.com/gtm.js?id=GTM-XXXX', {cache: 'reload'})` in
the console and reload.
