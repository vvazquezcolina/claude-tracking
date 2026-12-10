---
name: gtm-inspect
description: Inspect a published Google Tag Manager web container by its ID (GTM-XXXX) without opening the GTM UI. Downloads gtm.js fresh (bypassing the 15-minute browser cache) and lists every tag with its type, published name, IDs (GA4, Google Ads, Meta Pixel, TikTok...), event, firing and blocking triggers, consent requirements and paused state, plus the dataLayer events the container reacts to. Use when the user asks what a GTM container fires, whether an event or pixel is wired in GTM, which tag sends a duplicate, where a pixel ID comes from, or whether a publish is live.
argument-hint: <GTM-XXXX> [--event <name>] [--id <G-.../pixel>] [--vendor <name>]
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/inspect-gtm.mjs" *)
---

# Inspect a published GTM container

The published container is public: `https://www.googletagmanager.com/gtm.js?id=GTM-XXXX`.
Reading it answers "what does GTM actually do" faster and more reliably than clicking
through the UI, and it shows the live version, not a workspace draft.

## Run

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/inspect-gtm.mjs" $ARGUMENTS
```

Filters (combine as needed):

- `--event purchase`: tags that send `purchase` or fire on a dataLayer event called
  `purchase`, plus how many times the string appears in the file. Zero means nothing in
  this container can send or react to it.
- `--id <ID>`: tags that reference a measurement ID, Google Ads ID or pixel ID.
- `--vendor meta|ga4|google-ads|tiktok|clarity|posthog|...`
- `--json` for raw output.

Exit code 2 with HTTP 404: the container does not exist or was never published.

If you only have a URL, find the container IDs first with the `audit` skill (it inspects
every container it sees load) or by searching the page HTML for `GTM-`.

## Read it correctly

- In `rules`, `["add", 3, 7]` points at **indexes** in `tags[]`, not at `tag_id`. The table
  shows both; tell the user the `tag_id` and the tag name, which is what they can find in
  the GTM UI.
- Tag names are published only when the tag has "Include tag name" enabled; otherwise you
  get type + IDs + trigger, which is still enough to identify it.
- `Paused` tags publish no configuration at all, so their IDs and triggers are unknowable.
- `Community template` vendors are inferred from the template's permissions (scripts it may
  inject, globals it may touch) and its fields.
- `EVERY event (regex .*)` triggers fire once per dataLayer push. Unless the tag is set to
  once per page, it multiplies hits.
- `requires consent: ...` lists the tag's additional consent checks; `setup tag(s)` shows
  tag sequencing (for example a Meta base tag that must run first).
- IDs resolve through constant variables and lookup tables. A lookup table can hold
  different IDs per hostname (dev vs prod); all of them are listed.

## Typical questions

- **"Is event X wired?"** If the site pushes `dataLayer.push({event: 'X'})`, it reaches GA4
  only if a tag fires on that event. Run `--event X`. Sanity check: run it for an event that
  you know works; if that one appears and X does not, the absence is real.
- **"Where does this duplicate pixel come from?"** `--id <pixel>` lists every tag carrying
  it, with trigger and once-per setting. Compare with the page HTML (hard-coded base code).
- **"Is my publish live?"** Note the version number, publish, run again: the version must
  change. The user's browser can keep the old file for 15 minutes; this script never does.

For what happens at runtime (does the tag really fire, how many times), use the `audit` skill.
