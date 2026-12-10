// End-to-end: run the real script in headless Chrome against the broken fixture, served
// under a fake domain, with hits answered locally (--dry-run). Needs Chrome + network
// (gtag.js and fbevents.js are fetched from Google and Meta).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('fixture: every planted bug is graded from network evidence', { timeout: 180000 }, async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'ct-e2e-'));
  await new Promise((resolve, reject) => {
    execFile(process.execPath, [
      path.join(root, 'scripts/audit.mjs'), 'https://shop.example/',
      '--html', path.join(root, 'test/fixtures/broken-tracking.html'),
      '--dry-run', '--click', '#buy', '--out', out,
    ], { timeout: 170000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
  });
  const report = JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'));
  const ids = report.findings.map((f) => `${f.severity}:${f.id}`);

  assert.ok(ids.includes('high:ga4-duplicate-page-view'), ids.join(', '));
  assert.ok(ids.includes('high:meta-duplicate-event'), ids.join(', '));
  assert.ok(ids.includes('high:ga4-purchase-incomplete'), ids.join(', '));
  assert.ok(ids.includes('high:gtm-container-missing'), ids.join(', '));
  assert.ok(ids.includes('medium:meta-no-event-id'), ids.join(', '));
  assert.ok(ids.includes('info:ga4-custom-params'), ids.join(', '));
  // fbevents swallows the repeated PageView: the network must show one, and the tool must
  // not call it a duplicate just because the code calls it twice.
  assert.equal(report.hits.filter((h) => h.vendor === 'meta' && h.event === 'PageView').length, 1);
  assert.ok(ids.includes('low:meta-duplicate-init'), ids.join(', '));
});
