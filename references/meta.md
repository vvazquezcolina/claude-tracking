# Meta Pixel and Conversions API

## Browser hits

- Loader: `connect.facebook.net/<locale>/fbevents.js`.
- One config request per initialised pixel: `connect.facebook.net/signals/config/<PIXEL_ID>`.
- Events: `https://www.facebook.com/tr/` as a GET image or a form POST from a hidden frame.

| Param | Meaning |
|---|---|
| `id` | pixel / dataset ID |
| `ev` | event name (`PageView`, `Purchase`, ...) |
| `eid` | event ID, the de-duplication key against the Conversions API |
| `cd[value]`, `cd[currency]`, `cd[content_ids]` | custom data |
| `dl`, `rl` | page URL, referrer |
| `fbp` | browser id (`_fbp` cookie) |
| `ud[...]` | hashed advanced-matching fields |

`Microdata`, `SubscribedButtonClick` and `PageMetadata` are automatic events Meta sends on
its own; they are not configured events and never count as duplicates.

`fbevents.js` does not send hits when the user agent says `HeadlessChrome`. A headless audit
must present a normal Chrome user agent (the audit script does).

## "Duplicate Pixel ID"

The console warning `[Meta Pixel] - Duplicate Pixel ID: <id>` means `fbq('init', id)` ran
more than once (base code in the theme and in GTM, or `init` repeated inside every event
tag). `fbevents` ignores the repeated `init`, so `fbq.getState().pixels` shows the pixel
once. The warning alone is cosmetic. What inflates data is a repeated `track`: count the
`/tr` hits per pixel and event on one page load. In practice `fbevents` can also swallow an
identical repeated PageView, which is why only the network decides.

Where does it come from?

1. Is the base code in the served HTML? (`curl -sL <url> | grep -c "fbq('init'"`; 0 = not
   in the site code).
2. Which GTM tags carry the pixel? (`inspect-gtm GTM-XXXX --id <pixel>`), with their
   triggers and once-per setting.
3. `fbq('trackSingle', '<pixel>', 'Event')` targets one pixel when several are loaded.

## Conversions API de-duplication

Meta merges a browser event and a server event only when both carry the same event name
and the same `event_id`. Rules of thumb:

- Every conversion fired in the browser should carry `eventID`
  (`fbq('track', 'Purchase', data, { eventID: orderId })`), and the server must send the
  same value as `event_id`.
- A second server source (an e-commerce platform integration, a partner gateway,
  server-side GTM, or Meta's own automatic Conversions API) sending events with its own ids
  doubles them. Events Manager then shows a low "event coverage" in the deduplication panel.
- A Conversions API connection made at business level can enrol every dataset of that
  business portfolio, and one dataset can be enrolled by several portfolios. Turning
  auto-connect off does not detach datasets already connected; exclude them one by one.
- The deduplication metric lags 1-2 days and is a rolling 7-day average. Validate a fix
  with volume: server Purchases per day vs unique orders in the backend, about 1:1.
- From the browser you can prove only half of this: whether `eid` is present and stable.
  The server half lives in Events Manager (dataset > Settings > Conversions API
  connections, and History).
