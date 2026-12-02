#!/usr/bin/env node
// Optional UI regression guard for nmem-view.
//
//   npm i puppeteer-core            # once, anywhere: PUPPETEER_MODULE=/path/to/node_modules
//   node scripts/ui-guard.mjs http://127.0.0.1:8789/nmem-view [memory-path]
//
// It asserts the layout invariants that have actually broken before:
//   1. the reader opens without a blank band between title and article
//      (hero used to be stretched to the outline's height)
//   2. the selected list card keeps its title/excerpt (a flex item with
//      `overflow: hidden` used to shrink to its meta row)
//   3. a 390px viewport has no horizontal overflow and the reader sheet shows
//      its "back to list" affordance
//
// The module is resolved lazily so the repository does not depend on a browser
// driver for normal builds.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const puppeteerPath =
  process.env.PUPPETEER_MODULE ||
  process.env.PUPPETEER_CORE ||
  'puppeteer-core';
const puppeteer = require(puppeteerPath);

const base = (process.argv[2] || 'http://127.0.0.1:8789/nmem-view').replace(/\/$/, '');
const memoryPath = process.argv[3] || '';
const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const fail = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fail.push(name);
};

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: 'new',
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});

try {
  // --- first paint -------------------------------------------------------
  // The bundle is ~250KB gzipped; index.html must ship a boot skeleton (and the
  // pre-mount theme script) so the first paint is never a blank canvas.
  {
    const html = await (await fetch(`${base}/`)).text();
    check('index.html ships a boot skeleton', html.includes('nv-boot') && html.includes('nv-skel'));
    check('index.html resolves the theme before paint', html.includes('nmem_view_theme'));
  }

  // --- desktop -----------------------------------------------------------
  const page = await browser.newPage();
  // headless freezes animation timelines; the app honours this media query
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.setViewport({ width: 2020, height: 1100 });
  await page.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 800));

  const desk = await page.evaluate(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), height: Math.round(r.height) };
    };
    const card = document.querySelector('.memory-card.selected') || document.querySelector('.memory-card');
    return {
      hero: rect('.detail-hero'),
      article: rect('.detail-markdown-panel'),
      card: card
        ? {
            height: Math.round(card.getBoundingClientRect().height),
            titleHeight: Math.round(
              card.querySelector('.memory-card-title')?.getBoundingClientRect().height ?? 0,
            ),
          }
        : null,
    };
  });

  check(
    'hero is not stretched by the rail',
    desk.hero && desk.hero.height < 260,
    `hero height ${desk.hero?.height}px`,
  );
  check(
    'no blank band before the article',
    desk.article && desk.hero && desk.article.top - (desk.hero.top + desk.hero.height) < 80,
    `article top ${desk.article?.top}px vs hero bottom ${desk.hero && desk.hero.top + desk.hero.height}`,
  );
  check(
    'selected card keeps its title',
    desk.card && desk.card.height > 90 && desk.card.titleHeight > 0,
    `card ${desk.card?.height}px, title ${desk.card?.titleHeight}px`,
  );

  // --- phone -------------------------------------------------------------
  const phone = await browser.newPage();
  await phone.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await phone.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 800));

  const mobile = await phone.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: Math.max(
      document.documentElement.scrollWidth,
      document.body.scrollWidth,
    ),
    backVisible: (() => {
      const el = document.querySelector('.mobile-back');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && getComputedStyle(el).display !== 'none';
    })(),
    sheetLeft: Math.round(document.querySelector('.main-pane')?.getBoundingClientRect().left ?? -1),
  }));

  check(
    'phone viewport has no horizontal overflow',
    mobile.scrollWidth <= mobile.innerWidth + 1,
    `inner ${mobile.innerWidth}px vs scroll ${mobile.scrollWidth}px`,
  );
  check('phone reader exposes a back-to-list control', mobile.backVisible);
  check('phone reader sheet is on-screen', mobile.sheetLeft === 0, `left ${mobile.sheetLeft}px`);
} finally {
  await browser.close();
}

if (fail.length > 0) {
  console.error(`\n${fail.length} UI check(s) failed`);
  process.exit(1);
}
console.log('\nall UI checks passed');
