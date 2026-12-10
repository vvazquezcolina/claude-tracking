---
name: diagnose
description: Diagnose analytics data discrepancies with evidence instead of guesses. Covers GA4 reporting fewer users than Microsoft Clarity, Shopify or the backend; Meta Events Manager deduplication warnings and Purchases counted twice after a second Conversions API source appeared; GA4 event parameters that cannot be queried (unregistered custom dimensions, which are not retroactive); and tracking declared "verified" from a key-event screenshot or a Tag Assistant session. Use when numbers don't match between tools, a report blames tag coverage, someone claims an event is verified, or before acting on an analytics recommendation.
argument-hint: <what does not match, and where>
---

# Diagnose a data discrepancy

Most analytics "fixes" fail because the diagnosis was inferred from an aggregate number.
Ask for the smallest piece of evidence that can separate the hypotheses, get it, then act.
When a URL is involved, the `audit` skill provides the browser-side evidence.

Problem: `$ARGUMENTS`

## A. "This event is verified" (but nobody checked the data)

A star in GA4 Admin > Key events proves nothing: anyone can create a key event by typing a
name, even if that event never arrived. Tag Assistant proves one debug session with consent
accepted. Verify in layers, cheapest first, and stop at the first failure:

1. **Code in production:** the event is in the deployed bundle *and* has a call site (not
   just a helper function nobody calls).
2. **Transport:** a `dataLayer.push` only reaches GA4 if a GTM tag fires on it. Check the
   published container (`gtm-inspect` skill, `--event <name>`) and compare with an event
   that you know works. A direct `gtag('event', ...)` does not depend on GTM.
3. **Network:** the hit leaves the browser with the right parameters (`audit` skill with
   `--click` on the element that triggers it).
4. **Data:** GA4 Data API `runReport` with dimension `eventName` over recent days.
5. **Queryable:** every parameter the event carries is registered as a custom dimension
   (section C).

## B. GA4 shows far fewer users than Clarity (or another tool)

Do not accept "the tag doesn't load on every page" without evidence. A late start of the
tag produces the same aggregate gap and is far more common.

1. Count real routes (`sitemap.xml`, the build output). A one-page site rules out a route
   coverage problem immediately.
2. Pull the **daily** series of `activeUsers` for the reported period **plus the days
   after it**. Look for the day it goes from zero (or near zero) to normal.
3. Match that date with the deploy history (`git log`, CMS publish log). It usually lines up
   with the commit that added the tag or changed the deploy.
4. Only then look at the remaining legitimate differences: consent mode (GA4 drops or
   models denied traffic, some tools count it), bot filtering, different definitions
   (sessions vs users), thresholding.

```bash
curl -s -X POST "https://analyticsdata.googleapis.com/v1beta/properties/<PROPERTY_ID>:runReport" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"dateRanges":[{"startDate":"2026-01-01","endDate":"today"}],
       "dimensions":[{"name":"date"}],"metrics":[{"name":"activeUsers"}],
       "orderBys":[{"dimension":{"dimensionName":"date"}}]}'
```

## C. A GA4 parameter is "tracked" but cannot be broken down

A parameter without a registered custom dimension travels in the hit but is not queryable:
the Data API answers `customEvent:<param> is not a valid dimension`. Registering it later
**is not retroactive**, so every week without it is history that can never be segmented.
It fails silently: the event shows up in reports and everything looks fine until someone
asks for the breakdown.

```bash
# list (scope analytics.readonly)
curl -s "https://analyticsadmin.googleapis.com/v1beta/properties/<PROPERTY_ID>/customDimensions" \
  -H "Authorization: Bearer $TOKEN"
# create (scope analytics.edit)
curl -s -X POST "https://analyticsadmin.googleapis.com/v1beta/properties/<PROPERTY_ID>/customDimensions" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"parameterName":"plan_type","displayName":"Plan type","scope":"EVENT"}'
```

Make registration part of instrumenting, not a follow-up. The `audit` report lists the
custom parameters it saw in real hits, which is the list to compare against.
Volume sanity check: an interaction event above roughly 30-40 % of `page_view` deserves a
look for double firing.

## D. Meta counts Purchases twice / "Event deduplication: not meeting best practices"

Browser and server events de-duplicate only when they share `event_name` + `event_id`.
A second server source with its own ids doubles every conversion.

1. Browser side: run `audit` with `--click` on the purchase path. Every conversion hit must
   carry `eid`. No `eid` means no source can ever be de-duplicated against it.
2. List every server source: Events Manager > dataset > Settings > Conversions API
   connections, and the dataset's History tab. Look for platform integrations, a partner
   gateway, server-side GTM, and Meta's own automatic Conversions API, which mirrors
   browser events with its own ids.
3. A business-level CAPI connection can enrol every dataset in the business portfolio at
   once, and a dataset can be enrolled by more than one portfolio. Check each one.
4. Turning off auto-connect does not disconnect datasets already connected; exclude them
   explicitly.
5. Validate against the backend: server Purchases per day vs real unique orders should be
   about 1:1. The deduplication metric in Events Manager lags 1-2 days and is a rolling
   7-day average, so it cannot confirm a fix on the same day.

Do not switch on your own CAPI until stray sources are gone: adding a correct source on top
of a wrong one makes the double count worse. More detail:
[Meta reference](${CLAUDE_PLUGIN_ROOT}/references/meta.md).

## E. Reporting back

State which hypothesis the evidence rules out, which it supports, and what is still
unproven. Recommend the next check, not a fix, when the evidence is not there yet.
