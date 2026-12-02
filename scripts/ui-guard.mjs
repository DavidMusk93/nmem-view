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

  // --- usage record (local only) ----------------------------------------
  const usage = await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const cards = Array.from(document.querySelectorAll('.memory-card'));
    cards[0]?.click();
    await wait(500);
    cards[1]?.click();
    await wait(600);
    // palette: recent group must be present with an empty query
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    await wait(350);
    const paletteHints = Array.from(document.querySelectorAll('.palette-item .palette-hint')).map((n) => n.textContent);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(250);
    // open the usage sheet from the footer
    const openBtn = Array.from(document.querySelectorAll('.footer-hint')).find((b) => b.textContent?.includes('使用记录'));
    openBtn?.click();
    await wait(350);
    const card = document.querySelector('.usage-card');
    const stats = Array.from(card?.querySelectorAll('.usage-stats b') ?? []).map((n) => Number(n.textContent));
    const recentRows = card?.querySelectorAll('.usage-list li').length ?? 0;
    const actionRows = card?.querySelectorAll('.usage-actions li').length ?? 0;
    const stored = localStorage.getItem('nmem_view_usage_v1');
    // clear and confirm it empties
    Array.from(card?.querySelectorAll('button') ?? [])
      .find((b) => b.textContent?.includes('清空'))
      ?.click();
    await wait(300);
    const afterClear = document.querySelectorAll('.usage-list li').length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { paletteHints, stats, recentRows, actionRows, hasStore: !!stored, afterClear };
  });
  check(
    'usage record captures visits and actions',
    usage.recentRows >= 2 && usage.actionRows >= 1 && usage.stats[0] >= 2 && usage.hasStore,
    `recent ${usage.recentRows}, actions ${usage.actionRows}, stats ${usage.stats.join('/')}`,
  );
  check('usage record can be cleared', usage.afterClear === 0);
  check(
    'command palette surfaces recent visits when the query is empty',
    usage.paletteHints.some((hint) => /刚刚打开|分钟前打开|小时前打开|天前打开|最近/.test(hint ?? '')),
    `hints ${usage.paletteHints.slice(0, 4).join(',')}`,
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

  // --- phone: list header controls sit together (macOS window-controls style)
  const header = await phone.evaluate(() => {
    const group = document.querySelector('.list-header-actions');
    const headerEl = document.querySelector('.memory-list-header');
    if (!group || !headerEl) return null;
    const buttons = Array.from(group.querySelectorAll('button')).map((b) => {
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    });
    const g = group.getBoundingClientRect();
    const h = headerEl.getBoundingClientRect();
    return {
      buttons,
      gap: buttons.length === 2 ? Math.round(buttons[1].x - (buttons[0].x + buttons[0].w)) : -1,
      rightGap: Math.round(h.right - g.right),
      sameRow: buttons.length === 2 ? Math.abs(buttons[0].y - buttons[1].y) <= 1 : false,
      touch: buttons.every((b) => b.w >= 32 && b.h >= 32),
    };
  });
  check(
    'phone list controls are grouped and adjacent',
    header && header.gap >= 0 && header.gap <= 12 && header.sameRow && header.rightGap <= 14,
    header ? `gap ${header.gap}px, right gap ${header.rightGap}px, same row ${header.sameRow}` : 'group missing',
  );
  check('phone list controls have 32px+ touch targets', header ? header.touch : false);

  // --- phone: the reader sheet animates exactly once (no double bounce).
  // Motion must be measured without `prefers-reduced-motion`, otherwise the app
  // legitimately jumps instead of animating.
  const motion = await browser.newPage();
  await motion.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await motion.goto(`${base}/${memoryPath}`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 700));

  const sheetRun = await motion.evaluate(async () => {
    const pane = document.querySelector('.main-pane');
    const tx = () => {
      const m = new DOMMatrixReadOnly(getComputedStyle(pane).transform);
      return Math.round(m.m41);
    };
    const seenAnims = new Set();
    const sample = async (ms, step = 30) => {
      const out = [];
      for (let t = 0; t < ms; t += step) {
        out.push(tx());
        for (const a of document.getAnimations()) {
          seenAnims.add(a.animationName || a.constructor.name);
        }
        await new Promise((r) => setTimeout(r, step));
      }
      return out;
    };
    // close first (sheet is open at this point), then open again
    const closeSamples = [];
    document.querySelector('.mobile-back')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    closeSamples.push(...(await sample(450)));
    const openSamples = [];
    document.querySelector('.memory-card')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    openSamples.push(...(await sample(450)));
    const anims = [...seenAnims];
    return {
      closeSamples,
      openSamples,
      observedAnims: anims,
      viewTransitionAnims: anims.filter((n) => n.startsWith('-ua-view-transition')).length,
    };
  });
  const monotonic = (values, direction) => {
    const clean = values.filter((v, i) => i === 0 || v !== values[i - 1]);
    for (let i = 1; i < clean.length; i++) {
      if (direction === 'up' && clean[i] < clean[i - 1] - 2) return false;
      if (direction === 'down' && clean[i] > clean[i - 1] + 2) return false;
    }
    return true;
  };
  const hasIntermediate = (values) => {
    const uniq = [...new Set(values)];
    return uniq.filter((v) => Math.abs(v) > 4 && Math.abs(v) < 394).length >= 2;
  };
  check(
    'phone sheet closes in one monotonic motion',
    sheetRun.closeSamples.length > 2 &&
      monotonic(sheetRun.closeSamples, 'up') &&
      hasIntermediate(sheetRun.closeSamples) &&
      Math.abs(sheetRun.closeSamples.at(-1)) > 100,
    `${sheetRun.closeSamples.join(',')}`,
  );
  check(
    'phone sheet opens in one monotonic motion',
    sheetRun.openSamples.length > 2 &&
      monotonic(sheetRun.openSamples, 'down') &&
      hasIntermediate(sheetRun.openSamples) &&
      Math.abs(sheetRun.openSamples.at(-1)) < 40,
    `${sheetRun.openSamples.join(',')}`,
  );
  check(
    'phone switch does not stack a view transition on the sheet',
    sheetRun.viewTransitionAnims === 0,
    `${sheetRun.viewTransitionAnims} view-transition animations (seen: ${sheetRun.observedAnims.join(',') || 'none'})`,
  );
  await motion.close();
} finally {
  await browser.close();
}

if (fail.length > 0) {
  console.error(`\n${fail.length} UI check(s) failed`);
  process.exit(1);
}
console.log('\nall UI checks passed');
