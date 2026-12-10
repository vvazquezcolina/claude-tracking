#!/usr/bin/env node
// Inspect published GTM web containers without a browser and without the GTM UI.
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { fetchContainer, parseContainer } from './lib/gtm.mjs';
import { renderContainer } from './lib/report.mjs';

const HELP = `Usage: node scripts/inspect-gtm.mjs <GTM-XXXX> [more IDs] [options]

Options:
  --event <name>   Only tags that send this event or fire on this dataLayer event
  --id <id>        Only tags that reference this ID (G-..., AW-..., a pixel ID)
  --vendor <name>  Only tags of one vendor (ga4, meta, google-ads, tiktok, clarity, ...)
  --json           Print JSON instead of Markdown
  --out <file>     Also write the output to a file
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    event: { type: 'string' },
    id: { type: 'string' },
    vendor: { type: 'string' },
    json: { type: 'boolean', default: false },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
const ids = positionals.map((p) => p.trim().toUpperCase()).filter((p) => /^GTM-[A-Z0-9]+$/.test(p));
if (opt.help || !ids.length) {
  process.stdout.write(HELP);
  process.exit(opt.help ? 0 : 1);
}

const results = [];
for (const id of ids) {
  const f = await fetchContainer(id);
  if (!f.text) {
    results.push({ id, ok: false, status: f.status, url: f.url, fetchedAt: f.fetchedAt, error: f.error || (f.status === 404 ? 'container not found or never published' : undefined) });
    continue;
  }
  const c = { ...parseContainer(f.text, id), status: f.status, url: f.url, fetchedAt: f.fetchedAt };
  if (c.ok && opt.event) {
    // Sanity check from the field: if the name is not even in the file, nothing can send it.
    c.eventMentions = f.text.split(opt.event).length - 1;
  }
  if (c.ok && (opt.event || opt.id || opt.vendor)) {
    const ev = opt.event?.toLowerCase();
    c.matches = c.tags.filter((t) =>
      (!opt.vendor || t.vendor === opt.vendor)
      && (!opt.id || Object.values(t.ids).flat().includes(opt.id))
      && (!ev || (t.event || '').toLowerCase() === ev || t.firing.some((x) => x.toLowerCase().includes(`"${ev}"`)) || t.notes.some((n) => n.toLowerCase().includes(ev))));
  }
  results.push(c);
}

let output;
if (opt.json) {
  output = JSON.stringify(results, null, 2);
} else {
  const L = [];
  for (const c of results) {
    L.push(...renderContainer(c, { full: true, only: c.matches }));
    if (c.matches) {
      L.push(`Filter: ${[opt.event && `event "${opt.event}"`, opt.id && `ID ${opt.id}`, opt.vendor && `vendor ${opt.vendor}`].filter(Boolean).join(', ')} -> ${c.matches.length} matching tag(s).`);
      if (opt.event) L.push(`The string "${opt.event}" appears ${c.eventMentions} time(s) in the published gtm.js.${c.eventMentions === 0 ? ' Nothing in this container can send or react to it.' : ''}`);
      L.push('');
    }
  }
  output = L.join('\n');
}
process.stdout.write(output + '\n');
if (opt.out) await writeFile(opt.out, output + '\n');
if (results.some((r) => !r.ok)) process.exitCode = 2;
