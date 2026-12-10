# TikTok, Clarity, PostHog, Google Ads

## TikTok Pixel

- Loader: `analytics.tiktok.com/i18n/pixel/events.js?sdkid=<PIXEL_CODE>`.
- Events: POST JSON to `analytics.tiktok.com/api/v2/pixel` with `event`, `event_id`,
  `context.pixel.code` (the code also ends `message_id`). `/api/v2/pixel/act` and the IPv6
  enrichment calls are auxiliary.
- `Pageview` is sent by `ttq.page()`. Two per page load = duplicate base code.
- Conversions (`CompletePayment`, `PlaceAnOrder`, `SubmitForm`, `AddToCart`,
  `InitiateCheckout`...) need `event_id` to de-duplicate against the Events API.

## Microsoft Clarity

- Loader: `www.clarity.ms/tag/<PROJECT_ID>`; data: POST to `*.clarity.ms/collect`
  (compressed binary, counted not decoded).
- Two project IDs on one page split sessions and double the script cost.
- Clarity and GA4 count differently (sessions vs users, consent handling, bot filtering).
  A gap between them is a question for the daily series, not proof of missing tags; see the
  `diagnose` skill.

## PostHog

- Cloud hosts `*.posthog.com` / `*.i.posthog.com`; often reverse-proxied through the site's
  own domain (`/ingest/e/`). Recognised by path (`/e/`, `/i/v0/e/`, `/batch/`, `/capture/`)
  plus the `ver=` query parameter.
- Bodies may be JSON, base64 (`data=`) or gzip (`compression=gzip-js`). Events carry
  `event` and the project key (`phc_...`) as `token`/`api_key`.
- `$pageview` twice per load usually means `capture_pageview` is on and the code also calls
  `posthog.capture('$pageview')`.
- `/decide` or `/flags` is the config call; `/s/` is session recording.

## Google Ads

- `googleads.g.doubleclick.net/pagead/viewthroughconversion/<ID>/` and
  `www.google.com/pagead/conversion/<ID>/`: a `label` parameter means a conversion; without
  it, remarketing or tag config.
- `www.google.com/ccm/collect?tid=AW-...` and `/rmkt/collect/<ID>/` accompany the same page
  load; several requests for one AW ID per page are normal and not duplicates.
- A conversion duplicate is the same AW ID + same label sent twice for one action. Pass a
  `transaction_id` so Google de-duplicates repeats.
- Conversion Linker (`__gclidw`) stores the click id; without it, conversions from ad clicks
  on another page of the site are lost.
