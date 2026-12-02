#!/usr/bin/env node
// Verify that live owner relations never fall back to a service-worker cache.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_MODULE || 'puppeteer-core');
const base = process.argv[2];
if (!base) throw new Error('provide isolated instance URL');
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.goto(`${base.replace(/\/$/, '')}/`, { waitUntil: 'networkidle2' });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload({ waitUntil: 'networkidle2' });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const endpoint = `${base.replace(/\/$/, '')}/api/memories/test/live-relations`;
  const result = await page.evaluate(async (url) => {
    const response = await fetch(url);
    return { status: response.status, cacheControl: response.headers.get('cache-control') };
  }, endpoint);
  if (result.status !== 200 || result.cacheControl !== 'no-store') throw new Error(JSON.stringify(result));
  await page.setOfflineMode(true);
  const offline = await page.evaluate(async (url) => {
    try {
      const response = await fetch(url);
      return `unexpected HTTP ${response.status}`;
    } catch { return 'network error'; }
  }, endpoint);
  if (offline !== 'network error') throw new Error(offline);
  console.log('ok   live owner relations are no-store and never replayed offline');
} finally { await browser.close(); }
