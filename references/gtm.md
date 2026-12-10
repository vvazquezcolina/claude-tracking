# Reading a published GTM container

`https://www.googletagmanager.com/gtm.js?id=GTM-XXXX` is public and contains the live
version as JSON assigned to `var data = {...}`. The format is undocumented; this is what
holds up across real containers.

## Structure

```
data.resource.version      published version number
data.resource.tags[]       tags; `function` = type, `vtp_*` = fields, `tag_id` = id in the UI
data.resource.macros[]     variables; ["macro", N] anywhere points at macros[N]
data.resource.predicates[] conditions: {function:"_eq", arg0:["macro",N], arg1:"purchase"}
data.resource.rules[]      [["if", p...], ["unless", p...], ["add", t...], ["block", t...]]
data.permissions           what each custom template may do (scripts, globals, consent)
```

**The gotcha:** the numbers in `add`/`block` are indexes into `tags[]`, not `tag_id`.
Mixing them up sends you to the wrong tag. Always report the `tag_id` (and the tag name when
published) because that is what the user can find in the UI.

## Tag types (`function`)

| function | Type |
|---|---|
| `__googtag` | Google tag (`vtp_tagId`) |
| `__gaawc` | GA4 Configuration (legacy) |
| `__gaawe` | GA4 Event (`vtp_eventName`, `vtp_measurementIdOverride`) |
| `__awct` / `__sp` | Google Ads conversion / remarketing (`vtp_conversionId`, `vtp_conversionLabel`) |
| `__gclidw` | Conversion Linker |
| `__html` | Custom HTML (`vtp_html` holds the literal code) |
| `__img` | Custom image |
| `__cvt_<n>_<m>` / `__cvt_<ID>` | Community template; vendor inferred from `data.permissions` |
| `__paused` | Paused: no other configuration is published |
| `__cl`, `__lcl`, `__fsl`, `__sdl`, `__evl`, `__hl`, `__tl`, `__ytl` | Auto-event listeners (not tags) |

## Values

`["macro", N]` variable · `["template", "a", ["macro", 3], "b"]` concatenation ·
`["escape", value, ...]` escaping wrapper · `["list", ...]` · `["map", k, v, ...]`.
Constants (`__c`, `vtp_value`) are where IDs usually live; lookup tables (`__remm`, `__smm`)
can hold different IDs per hostname.

## Triggers

`_eq` equals, `_re` regex, `_cn` contains, `_sw` starts with, `_css` CSS selector, with
`negate` for "does not". On the Event variable (`__e`): `gtm.init_consent` Consent
Initialization, `gtm.init` Initialization, `gtm.js` Page View, `gtm.dom` DOM Ready,
`gtm.load` Window Loaded, `gtm.linkClick`, `gtm.formSubmit`, `gtm.historyChange`... A regex
`.*` on the event is "All events": it fires on every dataLayer push.

## Tag settings worth reading

- `once_per_event` / `once_per_load`: a base pixel set to once per event and attached to
  several triggers fires several times per page.
- `consent: ["list", "ad_storage", ...]`: additional consent checks.
- `setup_tags` / `teardown_tags`: tag sequencing.
- `metadata: ["map", "name", "..."]`: tag name, only with "Include tag name" on.

## Is the publish live?

`gtm.js` is served with `cache-control: private, max-age=900`. A tab opened before the
publish keeps the old container for up to 15 minutes (resource timing shows
`transferSize: 0`). Download it fresh (the scripts here always do), or in the page console:

```js
await fetch('https://www.googletagmanager.com/gtm.js?id=GTM-XXXX', { cache: 'reload' });
location.reload();
```

Also clear any frequency caps (cookies and `sessionStorage`) a tag uses before concluding
it "does not fire", and test a control page where the tag must not fire.
