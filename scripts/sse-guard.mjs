#!/usr/bin/env node
// Exercise live SSE updates against an isolated, writable seed-demo database.
// Usage: PUPPETEER_MODULE=... node scripts/sse-guard.mjs BASE DB_PATH
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const [base, db] = process.argv.slice(2);
if (!base || !db) throw new Error('provide base URL and isolated demo database path');
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sql = (query) => execFileSync('sqlite3', [db, query], { encoding: 'utf8' }).trim();
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  await page.goto(base, { waitUntil: 'networkidle2' });
  await page.waitForSelector('.memory-card.selected');
  await page.waitForSelector('.detail-markdown-panel');
  const focus = await page.evaluate(() => decodeURIComponent(location.pathname.split('/').pop()));
  const other = sql(`SELECT edge_id FROM canonical_objects WHERE object_type='Memory' AND edge_id <> '${focus}' LIMIT 1`);
  if (!other || !/^[\w-]+$/.test(focus) || !/^[\w-]+$/.test(other)) throw new Error('invalid demo IDs');
  await page.evaluate(() => {
    document.querySelector('.main-pane').scrollTop = 400;
    document.querySelector('.memory-list').scrollTop = 300;
  });
  await new Promise((r) => setTimeout(r, 400));
  const before = await page.evaluate(() => ({
    scroll: document.querySelector('.main-pane').scrollTop,
    first: document.querySelector('.memory-card')?.getAttribute('data-id'),
  }));
  if (before.scroll < 160) throw new Error('fixture must be scrolled while testing updates');
  sql(`INSERT INTO relationships (relationship_id, remote_identity, from_edge_id, to_edge_id, relation_type, canonical_json, canonical_digest, generation) VALUES ('sse-guard-relation', 'test', '${focus}', '${other}', 'guard_relation', '{}', '${'a'.repeat(64)}', 1); INSERT INTO canonical_objects (edge_id, space_id, object_type, canonical_json, canonical_digest, origin, generation, recorded_at_unix_ms, event_start, created_at_unix_ms, updated_at_unix_ms) SELECT 'sse-guard-new-memory', space_id, object_type, canonical_json, canonical_digest, origin, generation + 1, 9999999999999, event_start, created_at_unix_ms, updated_at_unix_ms FROM canonical_objects WHERE edge_id='${focus}';`);
  await page.waitForFunction(() => document.querySelector('.history-panel')?.textContent.includes('guard_relation') && document.querySelector('.memory-card[data-id="sse-guard-new-memory"]'), { timeout: 15000 });
  const after = await page.evaluate(() => ({ scroll: document.querySelector('.main-pane').scrollTop, pill: !!document.querySelector('.pending-pill') }));
  if (Math.abs(before.scroll - after.scroll) > 10 || after.pill) throw new Error(`reading position/pill: ${JSON.stringify({ before, after })}`);
  console.log(`ok   scrolled reader updates list and relationships automatically; scroll ${before.scroll} -> ${after.scroll}`);
} finally {
  await browser.close();
}
